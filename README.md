# Kredia
Kredia is a financial-services platform starter with customer loan workflows, document review, staff/manager tools, and a Gemini-powered financial guidance assistant.

## Stack
- Frontend: React + Vite
- Backend: Node.js + Express
- Database: MongoDB Atlas
- AI: Google Gemini API (server-side only)
- Hosting: Render (frontend static site + backend web service)

## Local development
1. Copy `backend/.env.example` to `backend/.env` and configure values.
2. Run `cd backend && npm install && npm run dev`.
3. In another terminal run `cd frontend && npm install && npm run dev`.
4. Set `VITE_API_URL=http://localhost:5000` in `frontend/.env`.

## Required backend environment
See `backend/.env.example`. Never commit real credentials. Set a strong `JWT_SECRET`, `MONGODB_URI`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in Render.

## Important production notes
- Change this GitHub repository to **Private** before handling real customer data.
- Configure HTTPS and exact `FRONTEND_URL` / `CORS_ORIGINS`.
- Customer documents are stored in MongoDB with authenticated, role-restricted download endpoints; set strict Atlas network access, backups, and retention policies. For larger-scale production, use private object storage with malware scanning and expiring signed URLs.
- Gemini is an assistant, not a lender: it must not approve loans, promise returns, or replace qualified financial/legal advice.
- Do not use this starter for real-money lending until licensing, KYC/AML, privacy, consumer-credit disclosures, security testing, and operational controls have been reviewed for the operating jurisdiction.

## Mailjet transactional email
Set these backend environment variables in Render (never commit real values):
- `MAILJET_API_KEY`
- `MAILJET_API_SECRET`
- `MAILJET_FROM_EMAIL` (a sender address verified in Mailjet)
- `MAILJET_FROM_NAME=Kredia`

Kredia sends a welcome email after registration and status notifications when a loan request is approved, rejected, or needs more information. Approval emails direct the customer to visit the bank in person; Kredia does not transfer or disburse funds through mobile-money APIs. If Mailjet is not configured or is temporarily unavailable, the core registration/review action still completes and the backend records the email failure in its logs.
