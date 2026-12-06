/**
 * GET /api/b2-status
 * Reports whether Backblaze B2 storage environment variables are configured.
 */
import { isB2Configured } from './_b2.js';

const MAX_FILE_SIZE_B2 = 500 * 1024 * 1024; // 500 MB
const MAX_FILE_SIZE_SUPABASE = 50 * 1024 * 1024; // 50 MB

export default async function handler(req, res) {
    if (req.method !== 'GET') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    const configured = isB2Configured();
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
        configured,
        provider: configured ? 'b2' : 'supabase',
        maxFileSize: configured ? MAX_FILE_SIZE_B2 : MAX_FILE_SIZE_SUPABASE
    });
}
