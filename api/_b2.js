/**
 * Shared Backblaze B2 (S3-Compatible) & Supabase Auth helpers.
 * Uses pure Node.js `node:crypto` AWS SigV4 signing — zero external SDK dependencies.
 * Leading underscore prevents Vercel from exposing this file as an HTTP route.
 */
import crypto from 'node:crypto';

let corsConfiguredForBucket = null;

export function getB2Config() {
    const keyId = (process.env.B2_KEY_ID || '').trim();
    const applicationKey = (process.env.B2_APPLICATION_KEY || '').trim();
    const bucket = (process.env.B2_BUCKET_NAME || '').trim();
    const rawEndpoint = (process.env.B2_ENDPOINT || '').trim();
    const host = rawEndpoint.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const inferredRegion = host.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i)?.[1] || '';
    const region = (process.env.B2_REGION || inferredRegion || 'us-west-004').trim();

    const supabaseUrl = (
        process.env.VITE_SUPABASE_URL ||
        process.env.NEXT_PUBLIC_SUPABASE_URL ||
        ''
    ).trim().replace(/\/+$/, '');

    const supabaseAnonKey = (
        process.env.VITE_SUPABASE_ANON_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
        ''
    ).trim();

    return {
        keyId,
        applicationKey,
        bucket,
        host,
        region,
        supabaseUrl,
        supabaseAnonKey
    };
}

export function isB2Configured() {
    const { keyId, applicationKey, bucket, host } = getB2Config();
    return Boolean(keyId && applicationKey && bucket && host);
}

/**
 * RFC 3986 URI encoding required by AWS SigV4.
 */
export function encodeRfc3986(str) {
    return encodeURIComponent(String(str)).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
}

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
    return crypto.createHmac('sha256', key).update(data).digest();
}

function getSigV4Dates(date = new Date()) {
    const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
    return {
        amzDate: iso,
        dateStamp: iso.slice(0, 8)
    };
}

function deriveSigningKey(secretKey, dateStamp, region, service = 's3') {
    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    return hmacSha256(kService, 'aws4_request');
}

function buildCanonicalQueryString(params) {
    return Object.keys(params)
        .filter((k) => params[k] !== undefined && params[k] !== null)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(params[k])}`)
        .join('&');
}

function buildObjectUriPath(bucket, objectKey) {
    const encodedBucket = encodeRfc3986(bucket);
    const encodedKey = String(objectKey)
        .split('/')
        .map((seg) => encodeRfc3986(seg))
        .join('/');
    return `/${encodedBucket}/${encodedKey}`;
}

/**
 * Create an AWS SigV4 Presigned URL for Backblaze B2 (GET or PUT).
 */
export function createPresignedB2Url({ method, objectKey, expiresIn = 300, extraQuery = {} }) {
    const { keyId, applicationKey, bucket, host, region } = getB2Config();
    if (!keyId || !applicationKey || !bucket || !host) {
        const err = new Error('Backblaze B2 is not configured');
        err.statusCode = 503;
        throw err;
    }

    const { amzDate, dateStamp } = getSigV4Dates();
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const canonicalUri = buildObjectUriPath(bucket, objectKey);

    const queryParams = {
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${keyId}/${credentialScope}`,
        'X-Amz-Date': amzDate,
        'X-Amz-Expires': String(expiresIn),
        'X-Amz-SignedHeaders': 'host',
        ...extraQuery
    };

    const canonicalQueryString = buildCanonicalQueryString(queryParams);
    const canonicalHeaders = `host:${host}\n`;
    const canonicalRequest = [
        method.toUpperCase(),
        canonicalUri,
        canonicalQueryString,
        canonicalHeaders,
        'host',
        'UNSIGNED-PAYLOAD'
    ].join('\n');

    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest)
    ].join('\n');

    const signingKey = deriveSigningKey(applicationKey, dateStamp, region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    return `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

/**
 * Execute an authenticated server-to-server S3 API request against Backblaze B2.
 */
export async function signedB2Request({ method, canonicalUri, queryParams = {}, headers = {}, body = '' }) {
    const { keyId, applicationKey, host, region } = getB2Config();
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');
    const payloadHash = sha256Hex(bodyBuf);
    const { amzDate, dateStamp } = getSigV4Dates();
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

    const allHeaders = {
        host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate
    };

    for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null) {
            allHeaders[k.toLowerCase()] = String(v).trim();
        }
    }

    const sortedHeaderKeys = Object.keys(allHeaders).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${allHeaders[k]}\n`).join('');
    const signedHeaders = sortedHeaderKeys.join(';');
    const canonicalQueryString = buildCanonicalQueryString(queryParams);

    const canonicalRequest = [
        method.toUpperCase(),
        canonicalUri,
        canonicalQueryString,
        canonicalHeaders,
        signedHeaders,
        payloadHash
    ].join('\n');

    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest)
    ].join('\n');

    const signingKey = deriveSigningKey(applicationKey, dateStamp, region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    const requestHeaders = {
        ...allHeaders,
        authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    };
    delete requestHeaders.host;

    const qs = canonicalQueryString ? `?${canonicalQueryString}` : '';
    const url = `https://${host}${canonicalUri}${qs}`;

    return await fetch(url, {
        method: method.toUpperCase(),
        headers: requestHeaders,
        body: method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD' || method.toUpperCase() === 'DELETE'
            ? undefined
            : bodyBuf
    });
}

/**
 * Delete a single object from Backblaze B2 via S3 DELETE.
 */
export async function deleteB2Object(objectKey) {
    const { bucket } = getB2Config();
    const canonicalUri = buildObjectUriPath(bucket, objectKey);
    return await signedB2Request({ method: 'DELETE', canonicalUri });
}

/**
 * Best-effort check to configure CORS on the B2 bucket automatically if `PUT` / `*` headers are missing.
 * Uses Backblaze B2 Native API (`b2_update_bucket`) first because B2 rejects S3 PutBucketCors
 * whenever dashboard presets have created B2 Native CORS rules.
 */
export async function ensureBucketCorsOnce() {
    const { keyId, applicationKey, bucket } = getB2Config();
    if (!bucket || !keyId || !applicationKey || corsConfiguredForBucket === bucket) return;
    corsConfiguredForBucket = bucket;

    try {
        const canonicalUri = `/${encodeRfc3986(bucket)}`;
        const checkRes = await signedB2Request({
            method: 'GET',
            canonicalUri,
            queryParams: { cors: '' }
        });

        if (checkRes.ok) {
            const existingXml = await checkRes.text();
            if (
                existingXml.includes('<AllowedMethod>PUT</AllowedMethod>') &&
                existingXml.includes('<AllowedHeader>*</AllowedHeader>')
            ) {
                return;
            }
        }

        // Authorize via B2 Native API to update corsRules cleanly (handles native rules + missing rules)
        const basicAuth = Buffer.from(`${keyId}:${applicationKey}`, 'utf8').toString('base64');
        const authRes = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
            headers: { Authorization: `Basic ${basicAuth}` }
        });

        if (authRes.ok) {
            const authData = await authRes.json();
            const storageApi = authData?.apiInfo?.storageApi;
            const apiUrl = storageApi?.apiUrl;
            const b2Token = authData?.authorizationToken;
            const accountId = authData?.accountId;

            if (apiUrl && b2Token && accountId) {
                const listRes = await fetch(`${apiUrl}/b2api/v3/b2_list_buckets`, {
                    method: 'POST',
                    headers: {
                        Authorization: b2Token,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        accountId,
                        bucketName: bucket
                    })
                });

                if (listRes.ok) {
                    const listData = await listRes.json();
                    const targetBucket = listData?.buckets?.find((b) => b.bucketName === bucket) || listData?.buckets?.[0];

                    if (targetBucket?.bucketId) {
                        const updateRes = await fetch(`${apiUrl}/b2api/v3/b2_update_bucket`, {
                            method: 'POST',
                            headers: {
                                Authorization: b2Token,
                                'Content-Type': 'application/json'
                            },
                            body: JSON.stringify({
                                accountId,
                                bucketId: targetBucket.bucketId,
                                bucketType: targetBucket.bucketType || 'allPrivate',
                                ifRevisionIs: targetBucket.revision,
                                corsRules: [
                                    {
                                        corsRuleName: 'scratchpadBrowserS3Uploads',
                                        allowedOrigins: ['*'],
                                        allowedHeaders: ['*'],
                                        allowedOperations: [
                                            's3_get',
                                            's3_head',
                                            's3_put',
                                            's3_post',
                                            's3_delete'
                                        ],
                                        exposeHeaders: ['ETag'],
                                        maxAgeSeconds: 3600
                                    }
                                ]
                            })
                        });

                        if (updateRes.ok) return;
                    }
                }
            }
        }

        // Fallback to S3 PutBucketCors if bucket has no native rules
        const corsXml = [
            '<CORSConfiguration>',
            '  <CORSRule>',
            '    <ID>ScratchpadBrowserAccess</ID>',
            '    <AllowedOrigin>*</AllowedOrigin>',
            '    <AllowedMethod>GET</AllowedMethod>',
            '    <AllowedMethod>PUT</AllowedMethod>',
            '    <AllowedMethod>HEAD</AllowedMethod>',
            '    <AllowedHeader>*</AllowedHeader>',
            '    <MaxAgeSeconds>3600</MaxAgeSeconds>',
            '    <ExposeHeader>ETag</ExposeHeader>',
            '  </CORSRule>',
            '</CORSConfiguration>'
        ].join('');

        const contentMd5 = crypto.createHash('md5').update(corsXml, 'utf8').digest('base64');
        await signedB2Request({
            method: 'PUT',
            canonicalUri,
            queryParams: { cors: '' },
            headers: {
                'content-type': 'application/xml',
                'content-md5': contentMd5
            },
            body: corsXml
        });
    } catch {
        // Non-fatal: bucket CORS may already be set manually
    }
}

/**
 * Read a JSON request body safely on both Vercel Node.js functions and Vite middleware.
 */
export async function readJsonBody(req, maxBytes = 1024 * 1024) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        return req.body;
    }
    if (typeof req.body === 'string') {
        return req.body ? JSON.parse(req.body) : {};
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bufChunk.length;
        if (total > maxBytes) {
            const err = new Error('Payload too large');
            err.statusCode = 413;
            throw err;
        }
        chunks.push(bufChunk);
    }
    const buf = Buffer.concat(chunks);
    if (!buf.length) return {};
    return JSON.parse(buf.toString('utf8'));
}

/**
 * Verify caller's Supabase JWT via Supabase Auth API.
 */
export async function verifySupabaseUser(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
    if (!match) return null;

    const jwt = match[1].trim();
    const { supabaseUrl, supabaseAnonKey } = getB2Config();
    if (!supabaseUrl || !supabaseAnonKey) {
        throw new Error('Supabase server environment variables are missing');
    }

    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
        headers: {
            apikey: supabaseAnonKey,
            Authorization: `Bearer ${jwt}`
        }
    });

    if (!userRes.ok) return null;
    const user = await userRes.json();
    if (!user?.id) return null;

    return { user, jwt };
}

/**
 * Verify user has view or edit permission on padId using Supabase RLS & helper RPCs.
 */
export async function verifyPadPermission(jwt, userId, padId, requireEdit = false) {
    const numericPadId = Number(padId);
    if (!Number.isInteger(numericPadId) || numericPadId <= 0) {
        return { allowed: false, pad: null };
    }

    const { supabaseUrl, supabaseAnonKey } = getB2Config();
    const headers = {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json'
    };

    const rpcName = requireEdit ? 'can_edit_pad' : 'can_view_pad';
    const [permRes, padRes] = await Promise.all([
        fetch(`${supabaseUrl}/rest/v1/rpc/${rpcName}`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ _pad_id: numericPadId, _user_id: userId })
        }),
        fetch(`${supabaseUrl}/rest/v1/pads?id=eq.${numericPadId}&select=id,type,content`, {
            headers
        })
    ]);

    if (!permRes.ok || !padRes.ok) {
        return { allowed: false, pad: null };
    }

    const allowed = await permRes.json();
    const pads = await padRes.json();
    const pad = Array.isArray(pads) && pads.length > 0 ? pads[0] : null;

    return { allowed: Boolean(allowed && pad), pad };
}

/**
 * Ensure an object key is scoped strictly inside `padId/` with no path traversal.
 */
export function verifyKeyBelongsToPad(storageKey, pad, padId, requireInPadContent = false) {
    if (typeof storageKey !== 'string' || !storageKey) return false;
    const normalized = storageKey.replace(/\\/g, '/');
    if (normalized.includes('..') || !normalized.startsWith(`${padId}/`)) {
        return false;
    }

    if (requireInPadContent) {
        const padFiles = pad?.content?.files;
        if (Array.isArray(padFiles)) {
            return padFiles.some((f) => f && f.storagePath === storageKey);
        }
        return false;
    }

    return true;
}
