/**
 * POST /api/b2-presign
 * Issues short-lived AWS SigV4 Presigned PUT (upload) or GET (download/preview) URLs
 * for direct browser <-> Backblaze B2 transfers up to 500 MB per file.
 */
import crypto from 'node:crypto';
import {
    isB2Configured,
    readJsonBody,
    verifySupabaseUser,
    verifyPadPermission,
    verifyKeyBelongsToPad,
    createPresignedB2Url,
    ensureBucketCorsOnce,
    encodeRfc3986
} from './_b2.js';

const MAX_FILE_SIZE = 500 * 1024 * 1024; // 500 MB

function buildContentDisposition(fileName, inline = false) {
    const safeAscii = String(fileName || 'download')
        .replace(/[^\x20-\x7E]/g, '_')
        .replace(/["\\;\r\n]/g, '_')
        .trim() || 'download';
    const type = inline ? 'inline' : 'attachment';
    return `${type}; filename="${safeAscii}"; filename*=UTF-8''${encodeRfc3986(fileName || 'download')}`;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    if (!isB2Configured()) {
        res.status(503).json({ configured: false, error: 'Backblaze B2 storage is not configured' });
        return;
    }

    try {
        const auth = await verifySupabaseUser(req);
        if (!auth) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const body = await readJsonBody(req);
        const action = body?.action;
        const padId = body?.padId;

        if (!padId || (action !== 'upload' && action !== 'download')) {
            res.status(400).json({ error: 'Invalid presign request' });
            return;
        }

        const requireEdit = action === 'upload';
        const { allowed, pad } = await verifyPadPermission(auth.jwt, auth.user.id, padId, requireEdit);
        if (!allowed) {
            res.status(403).json({ error: 'You do not have permission for this pad' });
            return;
        }

        if (action === 'upload') {
            const fileName = String(body?.fileName || '').trim();
            const fileSize = Number(body?.fileSize);

            if (!fileName || !Number.isFinite(fileSize) || fileSize < 0) {
                res.status(400).json({ error: 'Invalid file metadata' });
                return;
            }

            if (fileSize > MAX_FILE_SIZE) {
                res.status(413).json({ error: 'File exceeds the 500 MB maximum limit' });
                return;
            }

            await ensureBucketCorsOnce();

            const rawExt = fileName.includes('.') ? fileName.split('.').pop() : 'bin';
            const safeExt = (rawExt || 'bin').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bin';
            const randHex = crypto.randomBytes(6).toString('hex');
            const storageKey = `${padId}/${Date.now()}_${randHex}.${safeExt}`;

            const uploadUrl = createPresignedB2Url({
                method: 'PUT',
                objectKey: storageKey,
                expiresIn: 1800 // 30-minute upload window
            });

            res.setHeader('Cache-Control', 'no-store');
            res.status(200).json({
                configured: true,
                uploadUrl,
                storageKey
            });
            return;
        }

        // action === 'download'
        const storageKey = String(body?.storageKey || '').trim();
        const fileName = String(body?.fileName || 'download').trim();
        const inline = Boolean(body?.inline);

        if (!verifyKeyBelongsToPad(storageKey, pad, padId, true)) {
            res.status(403).json({ error: 'File does not belong to this pad' });
            return;
        }

        const downloadUrl = createPresignedB2Url({
            method: 'GET',
            objectKey: storageKey,
            expiresIn: 300, // 5-minute signed download URL
            extraQuery: {
                'response-content-disposition': buildContentDisposition(fileName, inline)
            }
        });

        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
            configured: true,
            downloadUrl
        });
    } catch (err) {
        console.error('b2-presign error:', err);
        res.status(err.statusCode || 500).json({ error: err.message || 'Presign failed' });
    }
}
