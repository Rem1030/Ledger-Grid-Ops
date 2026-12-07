# LedgerGrid Ops — Work Order & SLA Analytics

## Folder layout
```
your-project/
├── app.py                 ← Flask server code (kept on the backend, never served as static)
├── create_user.py         ← Admin CLI tool (Supabase Admin or --local SQLite accounts)
├── requirements.txt
├── .env                   ← Preserved Flask + Supabase environment configuration
├── reports.db             ← Local SQLite database (batches, profiles, custom charts, local_users)
├── templates/
│   ├── login.html
│   ├── reports.html
│   ├── index.html
│   ├── custom_charts.html
│   ├── manual.html
│   └── profile.html
└── static/
    ├── css/styles.css
    └── js/
        ├── login.js
        ├── reports.js
        ├── common.js
        ├── dashboard.js
        ├── profile.js
        └── custom_charts.js
```

## 1. Install & Run Flask
```bash
pip install -r requirements.txt
python app.py   # http://127.0.0.1:5007
```

Your `.env` file (`FLASK_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `AUTH_EMAIL_DOMAIN`) is already preserved and wired to `app.py`.

## 2. Create Your Working Login Account
You have two ways to create an account and pass `/login`:

### Option A — First-Time Account Setup right on `/login`
1. Start `python app.py` and open `http://127.0.0.1:5007/login`.
2. When no local account exists yet, click **"First time here? Create your working account"** on the login card.
3. Choose a username and password (12+ characters). It is hashed securely with `werkzeug.security` in `reports.db` and signs you straight in. (Once created, public self-registration locks automatically.)

### Option B — CLI Admin Tool (`create_user.py`)
Create a **local** working account without needing a Supabase secret key:
```bash
python create_user.py create admin --local
```
Or create/manage a **Supabase Auth** account (uses `SUPABASE_URL` from `.env` and asks for your Supabase secret key):
```bash
python create_user.py create juan.delacruz
python create_user.py reset  juan.delacruz
python create_user.py delete juan.delacruz
```

`POST /api/auth/login` automatically verifies Supabase Auth first and falls back to `local_users` in `reports.db`, so both account types work seamlessly.
