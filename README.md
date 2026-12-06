# AE Plags local backend

1. Install Node.js 18 or newer.
2. Open PowerShell in this folder.
3. Run `npm start`.
4. Open `http://127.0.0.1:3000`.

The local server validates the GitHub and Hugging Face tokens, stores them in `.aeplags-data/credentials.json`, uploads archives to `Crynixx/AePlags`, and updates `plugins.json` in `D3F4U1T-ccs/AePlags`.

`.aeplags-data/` is ignored by Git and is deleted by the admin logout action.
