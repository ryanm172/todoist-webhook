import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseCompletion, planUpdate } from './document.mjs';

const docsScope = 'https://www.googleapis.com/auth/documents';
const metadataUrl = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const paragraph = 'paragraph(bullet,paragraphStyle(namedStyleType),elements(textRun(content)))';
const fields = 'revisionId,tabs(tabProperties(tabId),documentTab('
  + 'namedRanges,body(content(startIndex,endIndex,' + paragraph + '))))';
const limit = 256 * 1024;

async function fetchApi(url, options, operation) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  if (response.ok) return response.json();
  const error = new Error(operation + ' failed with HTTP ' + response.status);
  const details = await response.json().catch(() => null);
  error.staleRevision = response.status === 400 && /revision/i.test(details?.error?.message ?? '');
  throw error;
}

function docsClient(config) {
  let accessToken;
  let expiresAt = 0;
  const endpoint = 'https://docs.googleapis.com/v1/documents/' + encodeURIComponent(config.documentId);

  async function token() {
    if (accessToken && Date.now() < expiresAt) return accessToken;
    const credentials = await fetchApi(metadataUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
    }, 'Cloud Run identity lookup');
    const account = encodeURIComponent(config.writerAccount);
    const impersonation = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'
      + account + ':generateAccessToken';
    const result = await fetchApi(impersonation, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + credentials.access_token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ scope: [docsScope] }),
    }, 'Google Docs token creation');
    accessToken = result.accessToken;
    expiresAt = Date.parse(result.expireTime) - 60_000;
    return accessToken;
  }

  return {
    async read() {
      const query = new URLSearchParams({ includeTabsContent: 'true', fields });
      return fetchApi(endpoint + '?' + query, {
        headers: { authorization: 'Bearer ' + await token() },
      }, 'Dev Blog read');
    },
    async write(update) {
      return fetchApi(endpoint + ':batchUpdate', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + await token(), 'content-type': 'application/json' },
        body: JSON.stringify(update),
      }, 'Dev Blog update');
    },
  };
}

function respond(response, status, message) {
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  response.end(message);
}

export function webhookServer(config, docs = docsClient(config)) {
  return createServer(async (request, response) => {
    const path = request.url?.split('?', 1)[0];
    if (request.method === 'GET' && path === '/healthz') return respond(response, 200, 'ok');
    if (request.method === 'GET' && path === '/todoist/oauth-return') {
      return respond(response, 200, 'Return to your Cloud Shell and follow the authorization prompt.');
    }
    if (request.method !== 'POST' || path !== '/todoist/webhook') {
      return respond(response, 404, 'Not found');
    }

    const signature = request.headers['x-todoist-hmac-sha256'];
    const deliveryId = request.headers['x-todoist-delivery-id'];
    if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{43}=$/u.test(signature)) {
      request.resume();
      return respond(response, 401, 'Invalid signature');
    }
    if (typeof deliveryId !== 'string' || !deliveryId || deliveryId.length > 200) {
      request.resume();
      return respond(response, 400, 'Invalid delivery ID');
    }

    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) {
          respond(response, 413, 'Payload too large');
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const expected = createHmac('sha256', config.signingSecret).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'base64'))) {
        return respond(response, 401, 'Invalid signature');
      }

      const event = JSON.parse(body.toString('utf8'));
      const completion = parseCompletion(event, config.projectId);
      if (!completion) return respond(response, 200, 'Skipped');

      for (let attempt = 0; attempt < 3; attempt++) {
        const update = planUpdate(await docs.read(), config.tabId, completion, deliveryId);
        if (!update) return respond(response, 200, 'Already imported');
        try {
          await docs.write(update);
          console.info('PlantShop completion imported');
          return respond(response, 200, 'Imported');
        } catch (error) {
          if (!error.staleRevision || attempt === 2) throw error;
        }
      }
    } catch (error) {
      // Provider response bodies and webhook payloads can contain private data.
      console.error('Webhook processing failed:', error instanceof SyntaxError ? 'invalid JSON' : error.message);
      return respond(response, 503, 'Unable to import completion');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = {
    signingSecret: process.env.TODOIST_SIGNING_SECRET,
    writerAccount: process.env.DOCS_WRITER_ACCOUNT,
    documentId: process.env.DEV_BLOG_ID,
    tabId: process.env.DEV_BLOG_TAB,
    projectId: process.env.TODOIST_PROJECT_ID,
  };
  if (Object.values(config).some(value => !value)) throw new Error('Webhook configuration is incomplete');
  webhookServer(config).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}
