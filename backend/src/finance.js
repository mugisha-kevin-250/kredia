import { ObjectId } from 'mongodb';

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
    { code: '4100', name: 'Fee income', type: 'income' }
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
      externalPayments: false,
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
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This reference has already been processed.' });
      throw error;
    } finally { await session.endSession(); }
    await audit(await currentUser(req), 'finance.loan_disbursed_recorded', 'loan', req.body.loanId, { amount, reference });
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
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This payment reference has already been processed.' });
      throw error;
    } finally { await session.endSession(); }
    await audit(await currentUser(req), 'finance.repayment_recorded', 'loan', req.body.loanId, { amount, principal, interest, fee, reference });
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

  function clientSession() {
    const client = db().client;
    if (!client) throw new Error('Database session support is unavailable.');
    return client.startSession();
  }
}
