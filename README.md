# PlantShop completion webhook

A Todoist completion writes a bullet into the matching Eastern-time date in Dev Blog Tab 2. The service reads the Todoist project and Google Docs tab IDs from its Cloud Run configuration.

## Deploy

1. Use a Google Cloud project with billing enabled and open Cloud Shell in that project. Clone this repository there.
2. Create a personal app in the [Todoist App Management Console](https://app.todoist.com/app/settings/integrations/app-management). Set the OAuth redirect URL to `https://localhost/plantshop-todoist`. Keep the Client ID and Client Secret in the console.
3. Set `DEV_BLOG_ID`, `DEV_BLOG_TAB`, and `TODOIST_PROJECT_ID` in your Cloud Shell environment before running `bash deploy.sh YOUR_PROJECT_ID`. Paste the Client Secret only at the hidden prompt. The script stores it in Secret Manager, sets up service accounts and deploys the Cloud Run service. The project must allow an HTTPS endpoint so Todoist can reach it. The service verifies the Todoist signature before processing.
4. Add the printed **Dev Blog editor** email as an editor of your Google Doc. Google shares the entire document with the account. The webhook writes to the configured tab.
5. In the Todoist app console, set the **webhook URL** to the address printed by deploy.sh. Subscribe to `item:completed`. Also subscribe to `item:updated` if you want recurring completions to appear. The webhook filters those events by Todoist's completion intent and ignores ordinary updates.
6. In Cloud Shell, run `python3 authorize.py YOUR_PROJECT_ID`. Enter the Client ID and approve the link in your browser. The localhost redirect may show a connection error. Copy the full URL from the address bar and paste it into the hidden Cloud Shell prompt. If the Todoist console rejects the localhost redirect, register the service URL ending in `/todoist/oauth-return` and pass that exact URL as the second argument to authorize.py.

## Verify the switch

Check off one real PlantShop task. Verify that its title appears once under **Completed from Todoist** in Tab 2 and any existing notes are in the same date section. If the task is missing, Cloud Run logs show whether the service received it and which operation failed. Pause the morning import after this check passes.

The webhook handles new events after authorization. The earlier backfill is already in the blog. A completion followed by unchecking remains in the development log. A later completion is a separate event.

## Local checks

Run `npm test` with Node 22. The tests use an in-memory Docs substitute and do not need secrets.

## Deploy on push

Run `bash setup-github-deploy.sh GCP_PROJECT OWNER/REPO` from Cloud Shell using your Google Cloud project owner account and a GitHub account with admin access to the repo. If GitHub CLI is signed out, use `gh auth login --hostname github.com --web`. The script grants the GitHub workflow a dedicated deploy identity through Workload Identity Federation and sets the GitHub repository variables.

GitHub Actions runs the unit tests and deploys successful pushes to `main` to the existing Cloud Run service. The Todoist app, secret, endpoint, and document access are configured on the live service. If the first deployment fails on federation immediately after setup, wait for the IAM changes to propagate and rerun the workflow from the Actions tab.
