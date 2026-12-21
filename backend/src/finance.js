import { ObjectId } from 'mongodb';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export function registerFinanceRoutes({ app, getDb, auth, roles, audit, currentUser }) {
  const db = getDb;
  const col = name => db().collection(name);
  const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  const enabled = () => process.env.BANKING_OPERATIONS_ENABLED === 'true';
  const safeId = id => ObjectId.isValid(String(id || ''));
  const accountDefaults = [
    { code: '1000', name: 'Cash and bank', type: 'asset' },
    { code: '1200', name: 'Loan receivables', type: 'asset' },
    { code: '4000', name: 'Interest income', type: 'income' },
    { code: '4100', name: 'Fee income', type: 'income' },
    { code: '2100', name: 'Payment processor receivable', type: 'asset' },
    { code: '5000', name: 'Payment processing expense', type: 'expense' }
  ];

  async function ensureAccounts() {
    for (const account of accountDefaults) {
      await col('chart_of_accounts').updateOne(
        { code: account.code },
        { $setOnInsert: { ...account, active: true, createdAt: new Date() } },
        { upsert: true }
      );
    }
  }

  async function postJournal({ reference, description, actor, lines, session }) {
    const debit = money(lines.reduce((sum, line) => sum + line.debit, 0));
    const credit = money(lines.reduce((sum, line) => sum + line.credit, 0));
    if (Math.abs(debit - credit) > 0.01 || debit <= 0) throw new Error('Journal entry is not balanced.');
    const entry = {
      reference, description, actorEmail: actor.email, actorId: actor.id,
      lines, totalDebit: debit, totalCredit: credit, createdAt: new Date()
    };
    const result = await col('journal_entries').insertOne(entry, { session });
    await col('ledger_entries').insertMany(lines.map(line => ({
      journalId: result.insertedId, reference, accountCode: line.accountCode,
      accountName: line.accountName, debit: line.debit, credit: line.credit,
      description, actorEmail: actor.email, createdAt: entry.createdAt
    })), { session });
    return result.insertedId;
  }

  app.get('/api/finance/capabilities', auth, (req, res) => {
    res.json({
      loanManagement: true, accountingLedger: true,
      depositTaking: enabled(),
      externalPayments: Boolean(process.env.FLW_SECRET_KEY),
      cardPayments: Boolean(process.env.FLW_SECRET_KEY), cardNetworks: ['Visa','Mastercard'],
      note: enabled()
        ? 'Deposit operations are enabled by the operator. Confirm licensing, provider contracts and controls before use.'
        : 'Deposit, savings and transfer operations are disabled until the institution is authorized and BANKING_OPERATIONS_ENABLED=true.'
    });
  });

  app.get('/api/finance/overview', auth, roles('staff', 'manager'), async (_req, res) => {
    await ensureAccounts();
    const [loanStats, paymentStats, products, journalCount, recentPayments] = await Promise.all([
      col('loans').aggregate([
        { $group: {
          _id: null, applications: { $sum: 1 },
          requested: { $sum: '$amount' },
          approved: { $sum: { $cond: [{ $in: ['$status', ['approved', 'disbursed', 'repaying', 'closed']] }, 1, 0] } },
          disbursed: { $sum: { $cond: [{ $in: ['$status', ['disbursed', 'repaying', 'closed']] }, { $ifNull: ['$disbursedAmount', '$approvedAmount'] }, 0] } },
          outstanding: { $sum: { $max: [0, { $subtract: [{ $ifNull: ['$disbursedAmount', '$approvedAmount'] }, { $ifNull: ['$paidPrincipal', 0] }] }] } }
        } }
      ]).toArray(),
      col('payments').aggregate([{ $group: { _id: null, count: { $sum: 1 }, collected: { $sum: '$amount' }, interest: { $sum: '$interestAmount' }, principal: { $sum: '$principalAmount' } } }]).toArray(),
      col('loan_products').countDocuments({ active: true }),
      col('journal_entries').countDocuments({}),
      col('payments').find({}, { projection: { loanId: 1, amount: 1, method: 1, reference: 1, createdAt: 1, actorEmail: 1 } }).sort({ createdAt: -1 }).limit(8).toArray()
    ]);
    res.json({
      loans: loanStats[0] || { applications: 0, requested: 0, approved: 0, disbursed: 0, outstanding: 0 },
      repayments: paymentStats[0] || { count: 0, collected: 0, interest: 0, principal: 0 },
      activeProducts: products, journalEntries: journalCount,
      recentPayments: recentPayments.map(p => ({ ...p, id: p._id.toString(), _id: undefined })),
      bankingOperationsEnabled: enabled()
    });
  });

  app.get('/api/finance/products', auth, async (_req, res) => {
    const list = await col('loan_products').find({}).sort({ createdAt: -1 }).limit(200).toArray();
    res.json({ products: list.map(p => ({ ...p, id: p._id.toString(), _id: undefined })) });
  });

  app.post('/api/finance/products', auth, roles('manager'), async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const type = String(req.body?.type || 'personal');
    const min = Number(req.body?.minAmount), max = Number(req.body?.maxAmount);
    const rate = Number(req.body?.annualInterestRate), maxTerm = Number(req.body?.maxTermMonths);
    const fee = Number(req.body?.processingFee || 0);
    if (name.length < 3 || name.length > 80 || !['personal','business','education','emergency','agriculture','asset_finance','salary'].includes(type) ||
      !Number.isFinite(min) || !Number.isFinite(max) || min < 50000 || max < min || max > 1000000000 ||
      !Number.isFinite(rate) || rate < 0 || rate > 100 || !Number.isInteger(maxTerm) || maxTerm < 1 || maxTerm > 120 ||
      !Number.isFinite(fee) || fee < 0 || fee > max) {
      return res.status(400).json({ error: 'Check product name, type, amount limits, interest rate, term and fee.' });
    }
    const product = {
      name, type, description: String(req.body?.description || '').trim().slice(0, 1000),
      minAmount: min, maxAmount: max, annualInterestRate: rate, maxTermMonths: maxTerm,
      repaymentFrequency: ['weekly','biweekly','monthly'].includes(req.body?.repaymentFrequency) ? req.body.repaymentFrequency : 'monthly',
      processingFee: fee, active: true, createdBy: req.user.email, createdAt: new Date(), updatedAt: new Date()
    };
    const result = await col('loan_products').insertOne(product);
    await audit(await currentUser(req), 'finance.loan_product_created', 'loan_product', result.insertedId, { name, type });
    res.status(201).json({ product: { ...product, id: result.insertedId.toString() } });
  });

  app.patch('/api/finance/products/:id', auth, roles('manager'), async (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: 'Invalid product ID.' });
    const active = Boolean(req.body?.active);
    const result = await col('loan_products').findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: { active, updatedAt: new Date(), updatedBy: req.user.email } },
      { returnDocument: 'after' }
    );
    if (!result) return res.status(404).json({ error: 'Loan product not found.' });
    await audit(await currentUser(req), 'finance.loan_product_updated', 'loan_product', req.params.id, { active });
    res.json({ product: { ...result, id: result._id.toString(), _id: undefined } });
  });

  app.get('/api/finance/payments', auth, roles('staff', 'manager'), async (_req, res) => {
    const list = await col('payments').find({}).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ payments: list.map(p => ({ ...p, id: p._id.toString(), _id: undefined })) });
  });

  app.post('/api/finance/disbursements', auth, roles('manager'), async (req, res) => {
    if (!safeId(req.body?.loanId)) return res.status(400).json({ error: 'Select a valid loan.' });
    const reference = String(req.body?.reference || '').trim().slice(0, 100);
    if (reference.length < 4) return res.status(400).json({ error: 'Enter the bank transaction reference confirming the real-world disbursement.' });
    const amount = money(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Enter a valid disbursement amount.' });
    const existing = await col('loans').findOne({ _id: new ObjectId(req.body.loanId) });
    if (!existing) return res.status(404).json({ error: 'Loan not found.' });
    if (existing.status !== 'approved') return res.status(409).json({ error: 'Only an approved loan can be recorded as disbursed.' });
    const approved = money(existing.approvedAmount || existing.amount);
    if (amount > approved || amount <= 0) return res.status(400).json({ error: 'Disbursement cannot exceed the approved loan amount.' });
    if (await col('disbursements').findOne({ reference })) return res.status(409).json({ error: 'This disbursement reference has already been recorded.' });
    await ensureAccounts();
    const session = clientSession();
    try {
      await session.withTransaction(async () => {
        await postJournal({ reference: 'DISB-' + reference, description: 'Loan disbursement recorded after external bank confirmation', actor: req.user,
          lines: [
            { accountCode: '1200', accountName: 'Loan receivables', debit: amount, credit: 0 },
            { accountCode: '1000', accountName: 'Cash and bank', debit: 0, credit: amount }
          ], session });
        await col('disbursements').insertOne({ loanId: req.body.loanId, amount, reference, method: String(req.body?.method || 'bank_transfer').slice(0, 40), actorEmail: req.user.email, createdAt: new Date() }, { session });
        await col('loans').updateOne({ _id: existing._id, status: 'approved' }, { $set: { status: 'disbursed', disbursedAmount: amount, paidPrincipal: 0, disbursementReference: reference, disbursedAt: new Date(), updatedAt: new Date() } }, { session });
        await createRepaymentSchedule({ ...existing, disbursedAmount: amount, disbursedAt: new Date() }, amount, session);
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This reference has already been processed.' });
      throw error;
    } finally { await session.endSession(); }
    await audit(await currentUser(req), 'finance.loan_disbursed_recorded', 'loan', req.body.loanId, { amount, reference });
    await amlFlag(existing.userId, reference, amount, 'loan_disbursement');
    res.status(201).json({ ok: true, message: 'Disbursement recorded. This records a transfer confirmed outside Kredia; it does not send money.', reference, amount });
  });

  app.post('/api/finance/repayments', auth, roles('staff', 'manager'), async (req, res) => {
    if (!safeId(req.body?.loanId)) return res.status(400).json({ error: 'Select a valid loan.' });
    const amount = money(req.body?.amount), principal = money(req.body?.principalAmount), interest = money(req.body?.interestAmount || 0), fee = money(req.body?.feeAmount || 0);
    const reference = String(req.body?.reference || '').trim().slice(0, 100);
    if (![amount, principal, interest, fee].every(Number.isFinite) || amount <= 0 || principal < 0 || interest < 0 || fee < 0 ||
      Math.abs(money(principal + interest + fee) - amount) > 0.01 || reference.length < 4) {
      return res.status(400).json({ error: 'Enter a unique reference and ensure principal + interest + fees equal the total payment.' });
    }
    const loan = await col('loans').findOne({ _id: new ObjectId(req.body.loanId) });
    if (!loan) return res.status(404).json({ error: 'Loan not found.' });
    if (!['disbursed','repaying'].includes(loan.status)) return res.status(409).json({ error: 'Only a disbursed loan can receive repayments.' });
    const originalPrincipal = money(loan.disbursedAmount || loan.approvedAmount || loan.amount);
    const outstanding = money(Math.max(0, originalPrincipal - Number(loan.paidPrincipal || 0)));
    if (principal > outstanding) return res.status(400).json({ error: 'Principal repayment exceeds the outstanding principal.' });
    if (await col('payments').findOne({ reference })) return res.status(409).json({ error: 'This payment reference has already been recorded.' });
    await ensureAccounts();
    await ensureSchedule(loan);
    const scheduleRows = await schedules().find({loanId:String(loan._id)}).toArray();
    const remainingInterest = roundMoney(scheduleRows.reduce((sum,row)=>sum+Math.max(0,row.interestDue-row.interestPaid),0));
    if (interest > remainingInterest + 0.01) return res.status(400).json({ error: 'Interest allocation exceeds the remaining scheduled interest.' });
    const session = clientSession();
    try {
      await session.withTransaction(async () => {
        const lines = [
          { accountCode: '1000', accountName: 'Cash and bank', debit: amount, credit: 0 },
          { accountCode: '1200', accountName: 'Loan receivables', debit: 0, credit: principal }
        ];
        if (interest) lines.push({ accountCode: '4000', accountName: 'Interest income', debit: 0, credit: interest });
        if (fee) lines.push({ accountCode: '4100', accountName: 'Fee income', debit: 0, credit: fee });
        await postJournal({ reference: 'PAY-' + reference, description: 'Loan repayment received and confirmed by bank staff', actor: req.user, lines, session });
        await col('payments').insertOne({ loanId: req.body.loanId, userId: loan.userId, amount, principalAmount: principal, interestAmount: interest, feeAmount: fee, reference,
          method: String(req.body?.method || 'cash').slice(0, 40), actorEmail: req.user.email, status: 'confirmed', createdAt: new Date() }, { session });
        const paidPrincipal = money(Number(loan.paidPrincipal || 0) + principal);
        const nextStatus = paidPrincipal >= originalPrincipal ? 'closed' : 'repaying';
        await col('loans').updateOne({ _id: loan._id, paidPrincipal: loan.paidPrincipal || 0 }, { $set: { paidPrincipal, status: nextStatus, updatedAt: new Date() } }, { session });
        await allocateSchedulePayment(req.body.loanId, principal, interest, session);
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This payment reference has already been processed.' });
      throw error;
    } finally { await session.endSession(); }
    await audit(await currentUser(req), 'finance.repayment_recorded', 'loan', req.body.loanId, { amount, principal, interest, fee, reference });
    await amlFlag(loan.userId, reference, amount, 'staff_recorded_repayment');
    res.status(201).json({ ok: true, message: 'Repayment recorded and posted to the double-entry ledger.', reference, amount });
  });

  app.get('/api/finance/ledger', auth, roles('manager'), async (_req, res) => {
    await ensureAccounts();
    const rows = await col('ledger_entries').find({}).sort({ createdAt: -1 }).limit(500).toArray();
    res.json({ entries: rows.map(r => ({ ...r, id: r._id.toString(), _id: undefined })) });
  });

  app.get('/api/finance/trial-balance', auth, roles('manager'), async (_req, res) => {
    await ensureAccounts();
    const [accounts, balances] = await Promise.all([
      col('chart_of_accounts').find({ active: true }).sort({ code: 1 }).toArray(),
      col('ledger_entries').aggregate([{ $group: { _id: '$accountCode', debit: { $sum: '$debit' }, credit: { $sum: '$credit' } } }]).toArray()
    ]);
    const map = new Map(balances.map(b => [b._id, b]));
    res.json({ accounts: accounts.map(a => {
      const b = map.get(a.code) || { debit: 0, credit: 0 };
      return { code: a.code, name: a.name, type: a.type, debit: money(b.debit), credit: money(b.credit), balance: money(b.debit - b.credit) };
    }) });
  });

  app.get('/api/finance/bank-accounts', auth, roles('manager'), async (_req, res) => {
    if (!enabled()) return res.status(403).json({ error: 'Deposit-taking and customer account operations are disabled pending institutional authorization.' });
    const list = await col('bank_accounts').find({}).sort({ createdAt: -1 }).limit(500).toArray();
    res.json({ accounts: list.map(a => ({ ...a, id: a._id.toString(), _id: undefined })) });
  });

  app.post('/api/finance/bank-accounts', auth, roles('manager'), async (req, res) => {
    if (!enabled()) return res.status(403).json({ error: 'Deposit-taking and customer account operations are disabled pending institutional authorization.' });
    const customerId = String(req.body?.customerId || '');
    if (!safeId(customerId)) return res.status(400).json({ error: 'Select a valid customer.' });
    const customer = await col('users').findOne({ _id: new ObjectId(customerId), role: 'customer' });
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });
    const accountNumber = 'KR' + Date.now().toString().slice(-10) + Math.floor(Math.random() * 90 + 10);
    const account = { accountNumber, customerId, customerName: customer.name, currency: 'RWF', type: ['current','savings'].includes(req.body?.type) ? req.body.type : 'savings', status: 'active', balance: 0, createdAt: new Date(), createdBy: req.user.email };
    const result = await col('bank_accounts').insertOne(account);
    await audit(await currentUser(req), 'finance.bank_account_created', 'bank_account', result.insertedId, { accountNumber });
    res.status(201).json({ account: { ...account, id: result.insertedId.toString() } });
  });


  const roundMoney = n => Math.round((Number(n)+Number.EPSILON)*100)/100;
  const schedules = () => col('repayment_schedules');
  function buildSchedule(loan, amount) {
    const principal=roundMoney(amount), term=Math.max(1,Math.min(120,Number(loan.termMonths||12))), rate=Math.max(0,Number(loan.annualInterestRate||0))/1200;
    const base=rate?principal*rate/(1-Math.pow(1+rate,-term)):principal/term;
    let balance=principal; const start=new Date(loan.disbursedAt||new Date()), rows=[];
    for(let n=1;n<=term;n++){
      const interest=roundMoney(balance*rate), principalDue=roundMoney(n===term?balance:Math.min(balance,base-interest));
      const dueDate=new Date(start); dueDate.setMonth(dueDate.getMonth()+n);
      rows.push({loanId:String(loan._id),userId:String(loan.userId),installmentNumber:n,dueDate,openingPrincipal:balance,principalDue,interestDue:interest,totalDue:roundMoney(principalDue+interest),principalPaid:0,interestPaid:0,totalPaid:0,status:'upcoming',createdAt:new Date()});
      balance=roundMoney(Math.max(0,balance-principalDue));
    }
    return rows;
  }
  async function createRepaymentSchedule(loan,amount,session){
    const loanId=String(loan._id);
    if(await schedules().countDocuments({loanId},{session})>0)return;
    const rows=buildSchedule(loan,amount);
    if(rows.length)await schedules().insertMany(rows,{session});
    await col('loans').updateOne({_id:loan._id},{$set:{scheduleGeneratedAt:new Date(),scheduleInstallments:rows.length}},{session});
  }
  async function allocateSchedulePayment(loanId,principal,interest,session){
    let pLeft=roundMoney(principal),iLeft=roundMoney(interest);
    const rows=await schedules().find({loanId:String(loanId)}).sort({installmentNumber:1}).toArray();
    for(const row of rows){
      if(pLeft<=0.001&&iLeft<=0.001)break;
      const i=roundMoney(Math.min(iLeft,Math.max(0,row.interestDue-row.interestPaid)));
      const p=roundMoney(Math.min(pLeft,Math.max(0,row.principalDue-row.principalPaid)));
      iLeft=roundMoney(iLeft-i);pLeft=roundMoney(pLeft-p);
      const ip=roundMoney(row.interestPaid+i),pp=roundMoney(row.principalPaid+p),tp=roundMoney(ip+pp);
      await schedules().updateOne({_id:row._id},{$set:{interestPaid:ip,principalPaid:pp,totalPaid:tp,status:tp+0.01>=row.totalDue?'paid':tp>0?'partial':new Date(row.dueDate)<new Date()?'overdue':'upcoming',updatedAt:new Date()}},{session});
    }
  }
  async function ensureSchedule(loan){
    const loanId=String(loan._id);
    if(!await schedules().countDocuments({loanId}))await createRepaymentSchedule(loan,loan.disbursedAmount||loan.approvedAmount||loan.amount);
    return schedules().find({loanId}).sort({installmentNumber:1}).toArray();
  }
  const constantTimeEqual=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&timingSafeEqual(x,y)};
  async function amlFlag(userId,reference,amount,source){
    const threshold=Number(process.env.AML_REVIEW_THRESHOLD_RWF||5000000);
    const count=await col('payments').countDocuments({userId:String(userId),createdAt:{$gte:new Date(Date.now()-86400000)}});
    const reasons=[];
    if(Number(amount)>=threshold)reasons.push('Transaction meets or exceeds the configured high-value review threshold.');
    if(count>=4)reasons.push('Multiple payments recorded for this customer within 24 hours.');
    if(!reasons.length)return;
    await col('aml_cases').updateOne({reference},{$setOnInsert:{userId:String(userId),reference,amount:Number(amount),source,reasons,status:'open',priority:Number(amount)>=threshold?'high':'medium',createdAt:new Date(),updatedAt:new Date()}},{upsert:true});
  }
  async function verifyFlutterwave(id){
    const response=await fetch('https://api.flutterwave.com/v3/transactions/'+encodeURIComponent(String(id))+'/verify',{headers:{Authorization:'Bearer '+process.env.FLW_SECRET_KEY}});
    const data=await response.json().catch(()=>({}));
    if(!response.ok||data.status!=='success'||!data.data)throw new Error('Payment verification failed with provider.');
    return data.data;
  }
  async function settleCardPayment(txRef,transactionId){
    const intent=await col('payment_intents').findOne({txRef});
    if(!intent)throw new Error('Payment reference not found.');
    if(intent.status==='paid')return {ok:true,alreadyPaid:true};
    const verified=await verifyFlutterwave(transactionId);
    if(verified.status!=='successful'||verified.payment_type!=='card'||verified.tx_ref!==txRef||String(verified.currency).toUpperCase()!=='RWF'||Math.abs(Number(verified.amount)-Number(intent.amount))>0.01)throw new Error('Verified payment details do not match Kredia payment intent.');
    const claim=await col('payment_intents').findOneAndUpdate({txRef,status:'pending'},{$set:{status:'processing',providerTransactionId:String(transactionId),updatedAt:new Date()}},{returnDocument:'after'});
    if(!claim){const latest=await col('payment_intents').findOne({txRef});if(latest?.status==='paid')return {ok:true,alreadyPaid:true};throw new Error('Payment is already processing.');}
    const loan=await col('loans').findOne({_id:new ObjectId(intent.loanId),userId:intent.userId});
    if(!loan||!['disbursed','repaying'].includes(loan.status)){await col('payment_intents').updateOne({txRef},{$set:{status:'pending'}});throw new Error('Loan is not eligible for repayment.');}
    const rows=await ensureSchedule(loan),amount=roundMoney(intent.amount);
    const remaining=roundMoney(rows.reduce((s,x)=>s+Math.max(0,x.totalDue-x.totalPaid),0));
    if(amount>remaining+0.01){await col('payment_intents').updateOne({txRef},{$set:{status:'pending',verificationNote:'Amount exceeds remaining scheduled installments; manual review required.'}});throw new Error('Payment exceeds remaining scheduled amount.');}
    let left=amount,principal=0,interest=0;
    const parts=[];
    for(const row of rows){
      if(left<=0.001)break;
      const i=roundMoney(Math.min(left,Math.max(0,row.interestDue-row.interestPaid)));left=roundMoney(left-i);
      const p=roundMoney(Math.min(left,Math.max(0,row.principalDue-row.principalPaid)));left=roundMoney(left-p);
      interest=roundMoney(interest+i);principal=roundMoney(principal+p);parts.push({row,i,p});
    }
    const session=clientSession();
    try{
      await session.withTransaction(async()=>{
        const lines=[{accountCode:'2100',accountName:'Payment processor receivable',debit:amount,credit:0},{accountCode:'1200',accountName:'Loan receivables',debit:0,credit:principal}];
        if(interest)lines.push({accountCode:'4000',accountName:'Interest income',debit:0,credit:interest});
        await postJournal({reference:'VISA-'+txRef,description:'Verified Visa/Mastercard card repayment through hosted Flutterwave checkout',actor:{id:'system',email:'flutterwave'},lines,session});
        await col('payments').insertOne({loanId:intent.loanId,userId:intent.userId,amount,principalAmount:principal,interestAmount:interest,feeAmount:0,reference:'VISA-'+txRef,method:'visa_card',provider:'flutterwave',providerTransactionId:String(transactionId),status:'confirmed',createdAt:new Date()},{session});
        await allocateSchedulePayment(intent.loanId,principal,interest,session);
        const paid=roundMoney(Number(loan.paidPrincipal||0)+principal),total=roundMoney(loan.disbursedAmount||loan.approvedAmount||loan.amount);
        await col('loans').updateOne({_id:loan._id,paidPrincipal:loan.paidPrincipal||0},{$set:{paidPrincipal:paid,status:paid+0.01>=total?'closed':'repaying',updatedAt:new Date()}},{session});
        await col('payment_intents').updateOne({txRef,status:'processing'},{$set:{status:'paid',paidAt:new Date(),updatedAt:new Date()}},{session});
      });
    }catch(e){await col('payment_intents').updateOne({txRef,status:'processing'},{$set:{status:'pending',updatedAt:new Date()}});throw e;}
    finally{await session.endSession();}
    await amlFlag(intent.userId,'VISA-'+txRef,amount,'visa_card');
    return {ok:true,reference:'VISA-'+txRef,amount};
  }


  app.post('/api/finance/payments/settlements',auth,roles('manager'),async(req,res)=>{
    const reference=String(req.body?.settlementReference||'').trim().slice(0,100);
    const refs=Array.isArray(req.body?.paymentReferences)?req.body.paymentReferences.map(x=>String(x).trim()).filter(Boolean):[];
    const gross=roundMoney(req.body?.grossAmount),fee=roundMoney(req.body?.feeAmount),net=roundMoney(req.body?.netAmount);
    if(reference.length<4||!refs.length||refs.length>500||![gross,fee,net].every(Number.isFinite)||gross<=0||fee<0||net<0||Math.abs(gross-fee-net)>.01)return res.status(400).json({error:'Provide a unique settlement reference, payment references, and gross = fee + net amounts.'});
    if(await col('payment_settlements').findOne({settlementReference:reference}))return res.status(409).json({error:'Settlement reference already recorded.'});
    const payments=await col('payments').find({reference:{$in:refs},provider:'flutterwave',method:'visa_card',status:'confirmed',settled:{$ne:true}}).toArray();
    if(payments.length!==refs.length)return res.status(409).json({error:'One or more payments are missing, duplicated, already settled or not card-provider payments.'});
    const actual=roundMoney(payments.reduce((s,p)=>s+Number(p.amount||0),0));
    if(Math.abs(actual-gross)>.01)return res.status(400).json({error:'Gross settlement amount does not equal the selected confirmed card payments.'});
    await ensureAccounts();const session=clientSession();
    try{await session.withTransaction(async()=>{
      const lines=[{accountCode:'1000',accountName:'Cash and bank',debit:net,credit:0},{accountCode:'2100',accountName:'Payment processor receivable',debit:0,credit:gross}];
      if(fee)lines.push({accountCode:'5000',accountName:'Payment processing expense',debit:fee,credit:0});
      await postJournal({reference:'SETTLE-'+reference,description:'Card processor settlement reconciled against confirmed customer payments',actor:req.user,lines,session});
      await col('payment_settlements').insertOne({settlementReference:reference,paymentReferences:refs,grossAmount:gross,feeAmount:fee,netAmount:net,provider:'flutterwave',createdBy:req.user.email,createdAt:new Date()},{session});
      await col('payments').updateMany({reference:{$in:refs},settled:{$ne:true}},{$set:{settled:true,settlementReference:reference,settledAt:new Date()}},{session});
    });}finally{await session.endSession();}
    await audit(await currentUser(req),'finance.card_settlement_recorded','payment_settlement',reference,{gross,fee,net,paymentCount:refs.length});
    res.status(201).json({ok:true,settlementReference:reference,grossAmount:gross,feeAmount:fee,netAmount:net,payments:refs.length});
  });

  app.get('/api/finance/payments/config',auth,(_req,res)=>res.json({provider:'Flutterwave hosted card checkout',cardNetworks:['Visa','Mastercard'],enabled:Boolean(process.env.FLW_SECRET_KEY),webhookConfigured:Boolean(process.env.FLW_SECRET_HASH),currency:'RWF',cardOnly:true,note:process.env.FLW_SECRET_KEY?'Hosted card checkout configured. Card details are collected by the provider, not Kredia.':'Set FLW_SECRET_KEY and FLW_SECRET_HASH in Render to activate card checkout.'}));
  app.post('/api/finance/payments/checkout',auth,async(req,res)=>{
    if(req.user.role!=='customer')return res.status(403).json({error:'Customer account required.'});
    if(!process.env.FLW_SECRET_KEY)return res.status(503).json({error:'Visa/Mastercard checkout is not configured. Add FLW_SECRET_KEY in Render.'});
    const id=String(req.body?.loanId||'');
    if(!safeId(id))return res.status(400).json({error:'Select a valid loan.'});
    const loan=await col('loans').findOne({_id:new ObjectId(id),userId:req.user.id});
    if(!loan||!['disbursed','repaying'].includes(loan.status))return res.status(404).json({error:'Active disbursed loan not found.'});
    const rows=await ensureSchedule(loan),next=rows.find(x=>x.status!=='paid');
    if(!next)return res.status(409).json({error:'No outstanding installment found.'});
    const amount=roundMoney(req.body?.amount===undefined?Math.max(0,next.totalDue-next.totalPaid):req.body.amount);
    if(!Number.isFinite(amount)||amount<100||amount>100000000)return res.status(400).json({error:'Enter a valid repayment amount in RWF.'});
    const txRef='KREDIA-'+randomUUID(),base=process.env.API_PUBLIC_URL||req.protocol+'://'+req.get('host');
    const redirectUrl=process.env.FLW_REDIRECT_URL||base+'/api/finance/payments/return';
    const customer=await col('users').findOne({_id:new ObjectId(req.user.id)},{projection:{name:1}});
    await col('payment_intents').insertOne({txRef,loanId:id,userId:req.user.id,customerEmail:req.user.email,amount,currency:'RWF',provider:'flutterwave',method:'visa_card',status:'pending',createdAt:new Date(),expiresAt:new Date(Date.now()+1800000)});
    const response=await fetch('https://api.flutterwave.com/v3/payments',{method:'POST',headers:{Authorization:'Bearer '+process.env.FLW_SECRET_KEY,'Content-Type':'application/json'},body:JSON.stringify({tx_ref:txRef,amount,currency:'RWF',redirect_url:redirectUrl,payment_options:'card',customer:{email:req.user.email,name:customer?.name||req.user.email},customizations:{title:'Kredia loan repayment',description:'Secure Visa/Mastercard repayment'},meta:{loanId:id,customerId:req.user.id}})});
    const payload=await response.json().catch(()=>({}));
    if(!response.ok||payload.status!=='success'||!payload.data?.link){await col('payment_intents').updateOne({txRef},{$set:{status:'failed',updatedAt:new Date()}});return res.status(502).json({error:'Card provider could not create checkout. Check merchant verification and API keys.'});}
    await col('payment_intents').updateOne({txRef},{$set:{checkoutUrl:payload.data.link,updatedAt:new Date()}});
    await audit(await currentUser(req),'finance.card_checkout_created','loan',id,{txRef,amount});
    res.status(201).json({checkoutUrl:payload.data.link,txRef,amount,currency:'RWF',cardNetworks:['Visa','Mastercard']});
  });
  app.get('/api/finance/payments/return',async(req,res)=>{
    const txRef=String(req.query.tx_ref||''),transactionId=String(req.query.transaction_id||''),front=(process.env.FRONTEND_URL||process.env.CORS_ORIGINS||'https://kredia-web.onrender.com').split(',')[0].trim().replace(/\/$/,'');
    try{if(req.query.status==='successful'&&txRef&&transactionId)await settleCardPayment(txRef,transactionId);else if(txRef)await col('payment_intents').updateOne({txRef,status:'pending'},{$set:{status:'cancelled',updatedAt:new Date()}});res.redirect(303,front+'/?payment='+(req.query.status==='successful'?'success':'not-completed'));}
    catch(e){console.error('Card payment verification:',e.message);res.redirect(303,front+'/?payment=verification-pending');}
  });
  app.post('/api/finance/payments/webhook',async(req,res)=>{
    if(!process.env.FLW_SECRET_HASH||!constantTimeEqual(process.env.FLW_SECRET_HASH,req.headers['verif-hash']))return res.sendStatus(401);
    const d=req.body?.data||{};
    if(req.body?.event!=='charge.completed'||!d.id||!d.tx_ref)return res.status(200).json({received:true,ignored:true});
    try{await settleCardPayment(String(d.tx_ref),String(d.id));res.json({received:true,processed:true});}
    catch(e){console.error('Flutterwave webhook:',e.message);res.status(202).json({received:true,processed:false});}
  });

  app.get('/api/finance/loan-schedules/:loanId',auth,async(req,res)=>{
    if(!safeId(req.params.loanId))return res.status(400).json({error:'Invalid loan ID.'});
    const filter={_id:new ObjectId(req.params.loanId)};
    if(req.user.role==='customer')filter.userId=req.user.id;else if(!['staff','manager'].includes(req.user.role))return res.sendStatus(403);
    const loan=await col('loans').findOne(filter);if(!loan)return res.sendStatus(404);
    const rows=await ensureSchedule(loan);res.json({loanId:req.params.loanId,installments:rows.map(x=>({...x,id:x._id.toString(),_id:undefined})),currency:'RWF'});
  });
  app.post('/api/finance/loan-schedules/:loanId/generate',auth,roles('manager'),async(req,res)=>{
    if(!safeId(req.params.loanId))return res.status(400).json({error:'Invalid loan ID.'});
    const loan=await col('loans').findOne({_id:new ObjectId(req.params.loanId),status:{$in:['disbursed','repaying']}});
    if(!loan)return res.status(404).json({error:'Disbursed loan not found.'});
    const rows=await ensureSchedule(loan);res.json({count:rows.length});
  });

  app.post('/api/finance/credit-assessments/:loanId',auth,roles('staff','manager'),async(req,res)=>{
    if(!safeId(req.params.loanId))return res.status(400).json({error:'Invalid loan ID.'});
    const loan=await col('loans').findOne({_id:new ObjectId(req.params.loanId)});if(!loan)return res.sendStatus(404);
    const [customer,docs,history]=await Promise.all([
      col('users').findOne({_id:new ObjectId(loan.userId)},{projection:{name:1}}),
      col('documents').find({userId:loan.userId},{projection:{kind:1,status:1}}).toArray(),
      col('loans').find({userId:loan.userId,_id:{$ne:loan._id}}).toArray()
    ]);
    const idOk=docs.some(d=>d.kind==='identity'&&d.status==='verified'),incomeOk=docs.some(d=>['income','bank_statement'].includes(d.kind)&&d.status==='verified');
    const amount=Number(loan.amount||0),income=Number(loan.monthlyIncome||0),term=Math.max(1,Number(loan.termMonths||1)),r=Number(loan.annualInterestRate||0)/1200;
    const installment=r?amount*r/(1-Math.pow(1+r,-term)):amount/term,dti=income>0?installment/income:1;
    let score=70;const factors=[];
    const factor=(name,impact,explanation)=>factors.push({factor:name,impact,explanation});
    if(dti<=.25){score+=15;factor('Installment-to-income','+15','Estimated installment is at most 25% of declared monthly income.');}
    else if(dti<=.4){score+=5;factor('Installment-to-income','+5','Estimated installment is between 25% and 40% of income.');}
    else{score-=20;factor('Installment-to-income','-20','Estimated installment exceeds 40% of income or income is missing.');}
    if(idOk){score+=8;factor('Identity verification','+8','Identity document verified by staff.');}else{score-=12;factor('Identity verification','-12','No verified identity document found.');}
    if(incomeOk){score+=7;factor('Income evidence','+7','Income or bank statement verified by staff.');}else{score-=8;factor('Income evidence','-8','No verified income evidence found.');}
    const adverse=history.filter(x=>['defaulted','written_off','charged_off'].includes(x.status)).length;
    if(adverse){const penalty=Math.min(30,adverse*15);score-=penalty;factor('Previous adverse history','-'+penalty,String(adverse)+' adverse historical loan records found.');}
    else factor('Previous loan history','0','No default or write-off record found in Kredia.');
    score=Math.max(0,Math.min(100,score));
    const assessment={loanId:req.params.loanId,userId:loan.userId,customerName:customer?.name||loan.applicantEmail||'Customer',score,riskBand:score>=75?'lower':score>=50?'moderate':'higher',estimatedMonthlyPayment:roundMoney(installment),debtToIncomeRatio:roundMoney(dti),factors,limitations:'Internal rules-based screening only. Not a credit-bureau report, automated approval, or substitute for human underwriting.',assessedBy:req.user.email,createdAt:new Date()};
    const saved=await col('credit_assessments').insertOne(assessment);await audit(await currentUser(req),'finance.credit_assessment_created','loan',req.params.loanId,{score,riskBand:assessment.riskBand});
    res.status(201).json({assessment:{...assessment,id:saved.insertedId.toString()}});
  });
  app.get('/api/finance/credit-assessments',auth,roles('staff','manager'),async(_req,res)=>{
    const rows=await col('credit_assessments').find({}).sort({createdAt:-1}).limit(200).toArray();res.json({assessments:rows.map(x=>({...x,id:x._id.toString(),_id:undefined}))});
  });

  app.get('/api/finance/aml/cases',auth,roles('manager'),async(req,res)=>{
    const filter=req.query.status&&req.query.status!=='all'?{status:String(req.query.status)}:{};
    const rows=await col('aml_cases').find(filter).sort({createdAt:-1}).limit(300).toArray();res.json({cases:rows.map(x=>({...x,id:x._id.toString(),_id:undefined}))});
  });
  app.post('/api/finance/aml/cases',auth,roles('staff','manager'),async(req,res)=>{
    const reason=String(req.body?.reason||'').trim().slice(0,1000);if(reason.length<8)return res.status(400).json({error:'Provide a clear compliance review reason.'});
    const item={reference:String(req.body?.reference||'MANUAL-'+randomUUID()),userId:String(req.body?.userId||''),amount:roundMoney(req.body?.amount||0),source:'manual_staff_review',reasons:[reason],status:'open',priority:'medium',createdAt:new Date(),updatedAt:new Date(),createdBy:req.user.email};
    const saved=await col('aml_cases').insertOne(item);await audit(await currentUser(req),'compliance.aml_case_opened','aml_case',saved.insertedId,{reference:item.reference});res.status(201).json({case:{...item,id:saved.insertedId.toString()}});
  });
  app.patch('/api/finance/aml/cases/:id',auth,roles('manager'),async(req,res)=>{
    if(!safeId(req.params.id))return res.status(400).json({error:'Invalid case ID.'});
    const status=String(req.body?.status||''),note=String(req.body?.resolutionNote||'').trim().slice(0,2000);
    if(!['open','investigating','reported','closed'].includes(status)||status==='closed'&&note.length<8)return res.status(400).json({error:'Choose a valid status and provide a resolution note before closing.'});
    const item=await col('aml_cases').findOneAndUpdate({_id:new ObjectId(req.params.id)},{$set:{status,resolutionNote:note,assignedTo:req.user.email,updatedAt:new Date()}},{returnDocument:'after'});
    if(!item)return res.sendStatus(404);await audit(await currentUser(req),'compliance.aml_case_updated','aml_case',req.params.id,{status});res.json({case:item});
  });

  app.post('/api/finance/reconciliation/import',auth,roles('manager'),async(req,res)=>{
    const rows=Array.isArray(req.body?.rows)?req.body.rows:[];if(!rows.length||rows.length>2000)return res.status(400).json({error:'Provide 1–2,000 parsed bank-statement rows.'});
    const batchId='REC-'+randomUUID(),matched=[],unmatched=[];
    for(const raw of rows){
      const reference=String(raw.reference||'').trim().slice(0,120),amount=roundMoney(raw.amount);
      if(!reference||!Number.isFinite(amount)||amount<=0){unmatched.push({reference,reason:'Missing reference or invalid amount'});continue;}
      const payment=await col('payments').findOne({reference}),disbursement=payment?null:await col('disbursements').findOne({reference}),settlement=payment||disbursement?null:await col('payment_settlements').findOne({settlementReference:reference}),record=payment||disbursement||settlement;
      if(!record){unmatched.push({reference,amount,reason:'No Kredia transaction with this reference'});continue;}
      const expected=settlement?Number(settlement.netAmount):Number(record.amount);
      if(Math.abs(expected-amount)>.01){unmatched.push({reference,amount,reason:'Amount mismatch',expectedAmount:expected});continue;}
      const type=payment?'payment':disbursement?'disbursement':'settlement',already=await col('reconciliation_matches').findOne({type,recordId:record._id.toString()});
      if(already){unmatched.push({reference,amount,reason:'Already reconciled'});continue;}
      await col('reconciliation_matches').insertOne({batchId,type,recordId:record._id.toString(),reference,amount,statementDate:raw.date?new Date(raw.date):null,description:String(raw.description||'').slice(0,300),matchedBy:req.user.email,matchedAt:new Date()});
      await col(type==='payment'?'payments':type==='disbursement'?'disbursements':'payment_settlements').updateOne({_id:record._id},{$set:{reconciled:true,reconciledAt:new Date(),reconciliationBatch:batchId}});
      matched.push({reference,amount,type});
    }
    const batch={batchId,rowCount:rows.length,matched:matched.length,unmatched:unmatched.length,matchedRows:matched,unmatchedRows:unmatched,createdBy:req.user.email,createdAt:new Date()};
    await col('reconciliation_batches').insertOne(batch);await audit(await currentUser(req),'finance.reconciliation_imported','reconciliation_batch',batchId,{rows:rows.length,matched:matched.length,unmatched:unmatched.length});res.status(201).json({batch});
  });
  app.get('/api/finance/reconciliation/batches',auth,roles('manager'),async(_req,res)=>{
    const rows=await col('reconciliation_batches').find({}).sort({createdAt:-1}).limit(50).toArray();res.json({batches:rows});
  });

  app.get('/api/finance/reports',auth,roles('staff','manager'),async(req,res)=>{
    const from=req.query.from?new Date(req.query.from):new Date(Date.now()-30*86400000),to=req.query.to?new Date(req.query.to):new Date();
    if(Number.isNaN(from.getTime())||Number.isNaN(to.getTime())||from>to)return res.status(400).json({error:'Invalid report date range.'});
    const range={createdAt:{$gte:from,$lte:to}};
    const [payments,disbursements,applications,activeLoans,openAml]=await Promise.all([
      col('payments').aggregate([{$match:range},{$group:{_id:null,count:{$sum:1},collected:{$sum:'$amount'},principal:{$sum:'$principalAmount'},interest:{$sum:'$interestAmount'}}}]).toArray(),
      col('disbursements').aggregate([{$match:range},{$group:{_id:null,count:{$sum:1},total:{$sum:'$amount'}}}]).toArray(),
      col('loans').countDocuments({createdAt:range.createdAt}),
      col('loans').countDocuments({status:{$in:['disbursed','repaying']}}),
      col('aml_cases').countDocuments({status:{$in:['open','investigating']}})
    ]);
    res.json({period:{from,to},applications,activeLoans,payments:payments[0]||{count:0,collected:0,principal:0,interest:0},disbursements:disbursements[0]||{count:0,total:0},openAmlCases:openAml});
  });
  app.get('/api/finance/arrears',auth,roles('staff','manager'),async(_req,res)=>{
    const now=new Date(),rows=await col('repayment_schedules').find({dueDate:{$lt:now},$expr:{$lt:[{$add:[{$ifNull:['$principalPaid',0]},{$ifNull:['$interestPaid',0]}]},'$totalDue']}}).sort({dueDate:1}).limit(2000).toArray();
    const installments=rows.map(r=>({loanId:r.loanId,userId:r.userId,installmentNumber:r.installmentNumber,dueDate:r.dueDate,daysPastDue:Math.max(0,Math.floor((now-new Date(r.dueDate))/86400000)),amountDue:Math.max(0,Number(r.totalDue||0)-Number(r.totalPaid||0))}));
    const grouped=new Map();for(const x of installments){const v=grouped.get(x.loanId)||{loanId:x.loanId,userId:x.userId,overdueInstallments:0,overdueAmount:0,maxDaysPastDue:0};v.overdueInstallments++;v.overdueAmount=money(v.overdueAmount+x.amountDue);v.maxDaysPastDue=Math.max(v.maxDaysPastDue,x.daysPastDue);grouped.set(x.loanId,v)}
    res.json({asOf:now,overdueInstallments:installments.length,overdueAmount:money(installments.reduce((a,x)=>a+x.amountDue,0)),loans:[...grouped.values()].sort((a,b)=>b.maxDaysPastDue-a.maxDaysPastDue),installments,defaultReviewThresholdDays:Number(process.env.DEFAULT_REVIEW_THRESHOLD_DAYS||90),note:'Past-due indicators are operational alerts only. No loan is automatically classified as defaulted or written off.'});
  });
  app.get('/api/finance/reports/export',auth,roles('staff','manager'),async(req,res)=>{
    const from=req.query.from?new Date(req.query.from):new Date(Date.now()-30*86400000),to=req.query.to?new Date(req.query.to):new Date();
    if(Number.isNaN(from.getTime())||Number.isNaN(to.getTime())||from>to)return res.status(400).json({error:'Invalid report date range.'});
    const [loanRows,paymentRows,disbursementRows]=await Promise.all([col('loans').find({createdAt:{$gte:from,$lte:to}}).project({applicantName:1,applicantEmail:1,type:1,amount:1,status:1,termMonths:1,createdAt:1}).toArray(),col('payments').find({createdAt:{$gte:from,$lte:to}}).project({reference:1,loanId:1,amount:1,principalAmount:1,interestAmount:1,status:1,createdAt:1}).toArray(),col('disbursements').find({createdAt:{$gte:from,$lte:to}}).project({reference:1,loanId:1,amount:1,createdAt:1}).toArray()]);
    const cell=v=>{let x=String(v??'');if(/^[=+@-]/.test(x))x="'"+x;return /[",\n\r]/.test(x)?'"'+x.replace(/"/g,'""')+'"':x};
    const lines=[['record_type','reference','customer','email','loan_type','amount_rwf','status','principal_rwf','interest_rwf','term_months','created_at'].join(',')];
    for(const l of loanRows)lines.push(['loan',l._id.toString(),l.applicantName,l.applicantEmail,l.type,l.amount,l.status,'','',l.termMonths,l.createdAt?.toISOString()].map(cell).join(','));
    for(const p of paymentRows)lines.push(['repayment',p.reference,p.loanId,'','',p.amount,p.status,p.principalAmount,p.interestAmount,'',p.createdAt?.toISOString()].map(cell).join(','));
    for(const d of disbursementRows)lines.push(['disbursement',d.reference,d.loanId,'','',d.amount,'recorded','','','',d.createdAt?.toISOString()].map(cell).join(','));
    await audit(await currentUser(req),'finance.report_exported','finance_report','loan_finance',{from:from.toISOString(),to:to.toISOString(),rows:lines.length-1});
    res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="kredia-financial-report.csv"');res.send('\uFEFF'+lines.join('\r\n'));
  });
  app.get('/api/finance/compliance/overview',auth,roles('manager'),async(_req,res)=>{
    const [open,investigating,reported,unverified]=await Promise.all([col('aml_cases').countDocuments({status:'open'}),col('aml_cases').countDocuments({status:'investigating'}),col('aml_cases').countDocuments({status:'reported'}),col('documents').countDocuments({status:{$ne:'verified'}})]);
    res.json({aml:{open,investigating,reported},documentsNeedingReview:unverified,limitations:'Screening alerts only; no external sanctions, PEP, credit bureau or statutory reporting provider is connected. No automated deletion of loan or accounting records is performed; retention periods must follow an approved legal and institutional schedule.'});
  });

  function clientSession() {
    const client = db().client;
    if (!client) throw new Error('Database session support is unavailable.');
    return client.startSession();
  }
}
