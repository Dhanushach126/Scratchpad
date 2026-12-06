/**
 * POST /api/b2-delete
 * Deletes one or more files from Backblaze B2 after verifying edit permission
 * and checking each storage key belongs to the requested pad.
 */
import {
    isB2Configured,
    readJsonBody,
    verifySupabaseUser,
    verifyPadPermission,
    verifyKeyBelongsToPad,
    deleteB2Object
} from './_b2.js';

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
        const padId = body?.padId;
        const keys = Array.isArray(body?.keys)
            ? body.keys.map((k) => String(k || '').trim()).filter(Boolean)
            : [];

        if (!padId || keys.length === 0) {
            res.status(400).json({ error: 'Missing padId or keys' });
            return;
        }

        const { allowed, pad } = await verifyPadPermission(auth.jwt, auth.user.id, padId, true);
        if (!allowed) {
            res.status(403).json({ error: 'You do not have permission to delete files in this pad' });
            return;
        }

        const deleted = [];
        const errors = [];

        for (const key of keys) {
            if (!verifyKeyBelongsToPad(key, pad, padId, false)) {
                errors.push({ key, error: 'Key does not belong to this pad' });
                continue;
            }

            try {
                const delRes = await deleteB2Object(key);
                if (delRes.ok || delRes.status === 204 || delRes.status === 404) {
                    deleted.push(key);
                } else {
                    const errText = await delRes.text();
                    errors.push({ key, error: `B2 delete failed (${delRes.status}): ${errText}` });
                }
            } catch (err) {
                errors.push({ key, error: err.message });
            }
        }

        if (deleted.length === 0 && errors.length > 0) {
            res.status(502).json({ error: errors[0].error, deleted, errors });
            return;
        }

        res.status(200).json({ deleted, errors });
    } catch (err) {
        console.error('b2-delete error:', err);
        res.status(err.statusCode || 500).json({ error: err.message || 'Delete failed' });
    }
}
