#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ $# -lt 2 || $# -gt 3 ]]; then
  printf 'Usage: bash setup-github-deploy.sh GCP_PROJECT OWNER/REPO [REGION]\n' >&2
  exit 2
fi
project="$1"
repo="$2"
region="${3:-us-central1}"
service=plantshop-dev-log
pool=plantshop-github
provider=github
deployer_id=plantshop-github
deployer="$deployer_id@$project.iam.gserviceaccount.com"

gh auth status --hostname github.com
if [[ "$(gh api "repos/$repo" --jq .permissions.admin)" != true ]]; then
  printf 'Use a GitHub account with admin access to %s.\n' "$repo" >&2
  exit 1
fi
gcloud run services describe "$service" --project="$project" --region="$region" \
  --format='value(status.latestReadyRevisionName)'
project_number="$(gcloud projects describe "$project" --format='value(projectNumber)')"
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project="$project"

repo_id="$(gh api "repos/$repo" --jq .id)"
owner_id="$(gh api "repos/$repo" --jq .owner.id)"
if [[ ! "$repo_id" =~ ^[0-9]+$ || ! "$owner_id" =~ ^[0-9]+$ ]]; then
  printf 'Could not resolve the numeric GitHub repo and owner IDs.\n' >&2
  exit 1
fi

bind_deployer_role() {
  local output status delay
  for delay in 2 4 8 16 32 32 0; do
    if output="$("$@" 2>&1)"; then
      return 0
    else
      status=$?
    fi
    if [[ "$output" != *"Service account $deployer does not exist"* || "$delay" == 0 ]]; then
      printf '%s\n' "$output" >&2
      return "$status"
    fi
    printf 'Waiting %ss for the deployer service account to propagate...\n' "$delay" >&2
    sleep "$delay"
  done
}

gcloud iam service-accounts describe "$deployer" --project="$project" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$deployer_id" --project="$project"
for role in roles/run.sourceDeveloper roles/serviceusage.serviceUsageConsumer; do
  bind_deployer_role gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$deployer" \
    --role="$role" --condition=None --quiet >/dev/null
done
for account in plantshop-hook plantshop-builder; do
  bind_deployer_role gcloud iam service-accounts add-iam-policy-binding "$account@$project.iam.gserviceaccount.com" \
    --project="$project" --member="serviceAccount:$deployer" --role=roles/iam.serviceAccountUser \
    --quiet >/dev/null
done

gcloud iam workload-identity-pools describe "$pool" --project="$project" \
  --location=global >/dev/null 2>&1 ||
  gcloud iam workload-identity-pools create "$pool" --project="$project" \
    --location=global --display-name='PlantShop GitHub deploy'
mapping='google.subject=assertion.sub,attribute.repository_id=assertion.repository_id'
condition="assertion.repository_id == '$repo_id' && assertion.repository_owner_id == '$owner_id' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == '$repo/.github/workflows/deploy.yml@refs/heads/main' && assertion.event_name in ['push', 'workflow_dispatch']"
if gcloud iam workload-identity-pools providers describe "$provider" --project="$project" \
  --location=global --workload-identity-pool="$pool" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers update-oidc "$provider" --project="$project" \
    --location=global --workload-identity-pool="$pool" \
    --attribute-mapping="$mapping" --attribute-condition="$condition"
else
  gcloud iam workload-identity-pools providers create-oidc "$provider" --project="$project" \
    --location=global --workload-identity-pool="$pool" --display-name='PlantShop GitHub Actions' \
    --issuer-uri=https://token.actions.githubusercontent.com \
    --attribute-mapping="$mapping" --attribute-condition="$condition"
fi

pool_path="projects/$project_number/locations/global/workloadIdentityPools/$pool"
gcloud iam service-accounts add-iam-policy-binding "$deployer" --project="$project" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/$pool_path/attribute.repository_id/$repo_id" \
  --quiet >/dev/null
gh variable set GCP_PROJECT --repo "$repo" --body "$project"
gh variable set GCP_REGION --repo "$repo" --body "$region"
gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$repo" --body "$pool_path/providers/$provider"
printf '\nAuto-deploy is configured. To verify it, run:\n'
printf 'gh workflow run deploy.yml --repo %s --ref main\n' "$repo"
