#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  printf 'Usage: bash deploy.sh PROJECT_ID [REGION]\n' >&2
  exit 2
fi
project_id="$1"
region="${2:-us-central1}"
service=plantshop-dev-log
runtime_id=plantshop-hook
writer_id=plantshop-docs
builder_id=plantshop-builder
secret_id=plantshop-todoist-signing
runtime_email="$runtime_id@$project_id.iam.gserviceaccount.com"
writer_email="$writer_id@$project_id.iam.gserviceaccount.com"
builder_email="$builder_id@$project_id.iam.gserviceaccount.com"
: "${DEV_BLOG_ID:?Set DEV_BLOG_ID to your Google Doc ID}"
: "${DEV_BLOG_TAB:?Set DEV_BLOG_TAB to your Google Docs tab ID}"
: "${TODOIST_PROJECT_ID:?Set TODOIST_PROJECT_ID to your Todoist project ID}"

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
gcloud billing projects describe "$project_id" --format='value(billingEnabled)' | grep -qi '^true$' || {
  printf 'Billing must be enabled for %s before deploying.\n' "$project_id" >&2
  exit 1
}
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com iamcredentials.googleapis.com docs.googleapis.com --project="$project_id"
for account in "$runtime_id" "$writer_id" "$builder_id"; do
  gcloud iam service-accounts describe "$account@$project_id.iam.gserviceaccount.com" \
    --project="$project_id" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$account" --project="$project_id"
done
gcloud projects add-iam-policy-binding "$project_id" --member="serviceAccount:$builder_email" \
  --role=roles/run.builder --condition=None --quiet >/dev/null

gcloud iam service-accounts add-iam-policy-binding "$writer_email" --project="$project_id" \
  --member="serviceAccount:$runtime_email" --role=roles/iam.serviceAccountTokenCreator --quiet >/dev/null

gcloud secrets describe "$secret_id" --project="$project_id" >/dev/null 2>&1 ||
  gcloud secrets create "$secret_id" --project="$project_id" --replication-policy=automatic
secret_version="$(gcloud secrets versions list "$secret_id" --project="$project_id" \
  --filter='state=ENABLED' --sort-by='~createTime' --limit=1 --format='value(name.basename())')"
if [[ -z "$secret_version" ]]; then
  read -rsp 'Paste the Todoist app Client Secret here (hidden): ' todoist_signing_secret
  printf '\n'
  [[ -n "$todoist_signing_secret" ]] || exit 2
  secret_version="$(printf '%s' "$todoist_signing_secret" | gcloud secrets versions add "$secret_id" \
    --data-file=- --project="$project_id" --format='value(name.basename())')"
  unset todoist_signing_secret
fi
gcloud secrets add-iam-policy-binding "$secret_id" --project="$project_id" \
  --member="serviceAccount:$runtime_email" --role=roles/secretmanager.secretAccessor --quiet >/dev/null

gcloud run deploy "$service" --project="$project_id" --region="$region" --source=. \
  --build-service-account="projects/$project_id/serviceAccounts/$builder_email" \
  --service-account="$runtime_email" --set-secrets="TODOIST_SIGNING_SECRET=$secret_id:$secret_version" \
  --set-env-vars="DOCS_WRITER_ACCOUNT=$writer_email,DEV_BLOG_ID=$DEV_BLOG_ID,DEV_BLOG_TAB=$DEV_BLOG_TAB,TODOIST_PROJECT_ID=$TODOIST_PROJECT_ID" \
  --no-invoker-iam-check --min-instances=0 --max-instances=2 --timeout=30s --quiet

service_url="$(gcloud run services describe "$service" --project="$project_id" --region="$region" \
  --format='value(status.url)')"
curl --fail --silent --show-error --retry 4 "$service_url/healthz" >/dev/null
printf '\nDev Blog editor: %s\nTodoist webhook URL: %s/todoist/webhook\n' "$writer_email" "$service_url"
