/**
 * File Pad Module
 * Supports Backblaze B2 S3-compatible direct uploads & downloads (up to 500MB per file, 10GB free)
 * with automatic fallback to Supabase Storage (50MB limit), folder uploads,
 * authorized image previews, and folder grouping.
 */
import { supabase } from './supabase.js';
import { showToast } from './toast.js';
import { getCurrentProfile } from './auth.js';

let currentPad = null;
let files = [];
let canEditFlag = false;
let collapsedFolders = new Set();
let b2Configured = null; // null = unchecked, true = Backblaze B2 active, false = Supabase fallback

const MAX_B2_FILE_SIZE = 500 * 1024 * 1024; // 500MB
const MAX_SUPABASE_FILE_SIZE = 50 * 1024 * 1024; // 50MB
const MAX_INLINE_PREVIEW_BYTES = 25 * 1024 * 1024; // Avoid auto-downloading massive raw images as thumbnails
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml'];

const previewUrlCache = new Map(); // `${padId}:${storagePath}` -> { url, expiresAt }

export function renderFilePad(pad, canEdit) {
    if (currentPad && currentPad.id !== pad.id) {
        clearPreviewCacheForPad(currentPad.id);
    }

    currentPad = pad;
    canEditFlag = canEdit;
    files = pad.content?.files || [];

    const root = document.getElementById('editor-root');
    if (!root) return;

    renderFileUI(root);

    ensureB2Status().then((configured) => {
        if (currentPad?.id === pad.id) {
            updateStorageHint(configured);
        }
    });
}

/**
 * Clean up all files in Backblaze B2 / Supabase Storage before an entire file pad is deleted.
 */
export async function cleanupPadStorage(pad) {
    const padFiles = pad?.content?.files;
    if (!pad || pad.type !== 'file' || !Array.isArray(padFiles) || padFiles.length === 0) {
        return;
    }

    const b2Keys = padFiles
        .filter((f) => f?.storageProvider === 'b2' && f?.storagePath)
        .map((f) => f.storagePath);
    const supabasePaths = padFiles
        .filter((f) => f?.storageProvider !== 'b2' && f?.storagePath)
        .map((f) => f.storagePath);

    if (b2Keys.length > 0) {
        try {
            const accessToken = await getAuthAccessToken();
            if (accessToken) {
                await fetch('/api/b2-delete', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${accessToken}`
                    },
                    body: JSON.stringify({ padId: pad.id, keys: b2Keys })
                });
            }
        } catch (err) {
            console.warn('Best-effort Backblaze B2 cleanup failed:', err);
        }
    }

    if (supabasePaths.length > 0) {
        try {
            await supabase.storage.from('pad-files').remove(supabasePaths);
        } catch (err) {
            console.warn('Best-effort Supabase cleanup failed:', err);
        }
    }

    clearPreviewCacheForPad(pad.id);
}

async function ensureB2Status() {
    if (b2Configured !== null) return b2Configured;

    try {
        const res = await fetch('/api/b2-status');
        if (res.ok) {
            const data = await res.json();
            b2Configured = Boolean(data?.configured);
            return b2Configured;
        }
    } catch (err) {
        console.warn('Could not check Backblaze B2 status:', err);
    }

    b2Configured = false;
    return false;
}

function getStorageHintText(configured) {
    if (configured === true) {
        return 'Max 500MB per file · Backblaze B2';
    }
    if (configured === false) {
        return 'Max 50MB per file · Supabase Storage';
    }
    return 'Checking storage limit…';
}

function updateStorageHint(configured) {
    const hint = document.getElementById('storage-limit-hint');
    if (hint) {
        hint.textContent = getStorageHintText(configured);
    }
}

function renderFileUI(root) {
    const { folders, looseFiles } = groupFilesByFolder(files);
    const hasFolders = Object.keys(folders).length > 0;

    root.innerHTML = `
        <div class="file-pad-container">
            ${canEditFlag ? `
                <div class="file-upload-zone">
                    <div class="file-dropzone" id="file-dropzone">
                        <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>
                        <p>Drag & drop files or folders here, or <span class="file-dropzone-accent">browse files</span></p>
                        <p id="storage-limit-hint" style="font-size: var(--font-size-xs); color: var(--color-text-tertiary);">${getStorageHintText(b2Configured)}</p>
                        <input type="file" id="file-input" multiple />
                    </div>
                    <button class="file-folder-btn" id="folder-upload-btn" title="Upload entire folder">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/><line x1="12" x2="12" y1="10" y2="16"/><line x1="9" x2="15" y1="13" y2="13"/></svg>
                        Upload Folder
                        <input type="file" id="folder-input" webkitdirectory directory multiple />
                    </button>
                </div>
                <div class="file-upload-progress hidden" id="upload-progress">
                    <div class="upload-progress-track">
                        <div class="upload-progress-bar" id="upload-progress-bar"></div>
                    </div>
                    <span class="upload-progress-text" id="upload-progress-text">Uploading...</span>
                </div>
            ` : ''}
            <div class="file-list-container" id="file-list-container">
                ${files.length === 0 ? `
                    <div class="placeholder-block" style="grid-column: 1 / -1;">
                        <svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>
                        <p>No files uploaded yet</p>
                    </div>
                ` : `
                    ${Object.entries(folders).map(([folderName, folderFiles]) => renderFolderGroup(folderName, folderFiles)).join('')}
                    ${looseFiles.length > 0 ? `
                        ${hasFolders ? '<div class="file-section-label">Individual Files</div>' : ''}
                        <div class="file-grid">
                            ${looseFiles.map((f) => renderFileCard(f.file, f.index)).join('')}
                        </div>
                    ` : ''}
                `}
            </div>
        </div>
    `;

    bindFileEvents(root);
    loadB2Previews(root);
}

/**
 * Group files by their folder path. Files without a folderPath are "loose".
 */
function groupFilesByFolder(filesList) {
    const folders = {};
    const looseFiles = [];

    filesList.forEach((file, index) => {
        if (file.folderPath) {
            const topFolder = file.folderPath.split('/')[0];
            if (!folders[topFolder]) folders[topFolder] = [];
            folders[topFolder].push({ file, index });
        } else {
            looseFiles.push({ file, index });
        }
    });

    return { folders, looseFiles };
}

/**
 * Render a collapsible folder group with its files.
 */
function renderFolderGroup(folderName, folderFiles) {
    const isCollapsed = collapsedFolders.has(folderName);
    const totalSize = folderFiles.reduce((sum, f) => sum + (f.file.size || 0), 0);
    const fileCount = folderFiles.length;

    return `
        <div class="file-folder-group" data-folder="${escapeAttr(folderName)}">
            <button class="file-folder-header" data-folder-toggle="${escapeAttr(folderName)}">
                <svg class="folder-chevron ${isCollapsed ? '' : 'open'}" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
                <svg class="folder-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>
                <span class="folder-name">${escapeHtml(folderName)}</span>
                <span class="folder-meta">${fileCount} file${fileCount !== 1 ? 's' : ''} · ${formatFileSize(totalSize)}</span>
                ${canEditFlag ? `
                    <button class="btn-icon file-folder-delete-btn" data-folder-delete="${escapeAttr(folderName)}" title="Delete folder">
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/></svg>
                    </button>
                ` : ''}
            </button>
            <div class="file-folder-content ${isCollapsed ? 'collapsed' : ''}">
                <div class="file-grid">
                    ${folderFiles.map((f) => renderFileCard(f.file, f.index, true)).join('')}
                </div>
            </div>
        </div>
    `;
}

function renderFileCard(file, index, showPath = false) {
    const isImage = IMAGE_TYPES.includes(file.type);
    const sizeStr = formatFileSize(file.size);
    const displayPath = showPath && file.folderPath
        ? file.folderPath.split('/').slice(1).join('/')
        : '';

    let previewAttr = '';
    let previewHtml = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;

    if (isImage) {
        if (file.storageProvider === 'b2' && file.storagePath) {
            const cacheKey = `${currentPad?.id}:${file.storagePath}`;
            const cached = previewUrlCache.get(cacheKey);
            if (cached && cached.expiresAt > Date.now()) {
                previewHtml = `<img src="${escapeAttr(cached.url)}" alt="${escapeAttr(file.name)}" loading="lazy" />`;
            } else if ((file.size || 0) <= MAX_INLINE_PREVIEW_BYTES) {
                previewAttr = `data-b2-preview="${escapeAttr(file.storagePath)}" data-b2-name="${escapeAttr(file.name)}"`;
            }
        } else if (file.url) {
            previewHtml = `<img src="${escapeAttr(file.url)}" alt="${escapeAttr(file.name)}" loading="lazy" />`;
        }
    }

    return `
        <div class="file-card" data-index="${index}">
            <div class="file-card-preview" ${previewAttr}>
                ${previewHtml}
            </div>
            <div class="file-card-name" title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</div>
            ${displayPath ? `<div class="file-card-path" title="${escapeAttr(displayPath)}">${escapeHtml(displayPath)}</div>` : ''}
            <div class="file-card-meta">${sizeStr}</div>
            <div class="file-card-actions">
                <button class="btn btn-ghost btn-sm file-download-btn" data-index="${index}">
                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
                    Download
                </button>
                ${canEditFlag ? `
                    <button class="btn btn-danger btn-sm file-delete-btn" data-index="${index}">
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/></svg>
                        Delete
                    </button>
                ` : ''}
            </div>
        </div>
    `;
}

/**
 * Lazily request presigned GET URLs for private B2 image previews.
 */
async function loadB2Previews(root) {
    if (!currentPad) return;
    const targetPadId = currentPad.id;
    const placeholders = Array.from(root.querySelectorAll('.file-card-preview[data-b2-preview]'));
    if (placeholders.length === 0) return;

    const accessToken = await getAuthAccessToken();
    if (!accessToken) return;

    const queue = [...placeholders];
    const workerCount = Math.min(4, queue.length);

    async function worker() {
        while (queue.length > 0) {
            const box = queue.shift();
            if (!box || !box.isConnected || currentPad?.id !== targetPadId) return;

            const storageKey = box.dataset.b2Preview;
            const fileName = box.dataset.b2Name || 'preview';
            if (!storageKey) continue;

            const cacheKey = `${targetPadId}:${storageKey}`;
            const cached = previewUrlCache.get(cacheKey);
            let url = cached && cached.expiresAt > Date.now() ? cached.url : null;

            if (!url) {
                try {
                    const res = await fetch('/api/b2-presign', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${accessToken}`
                        },
                        body: JSON.stringify({
                            action: 'download',
                            padId: targetPadId,
                            storageKey,
                            fileName,
                            inline: true
                        })
                    });
                    if (!res.ok) continue;

                    const data = await res.json();
                    if (!data?.downloadUrl || currentPad?.id !== targetPadId) continue;

                    url = data.downloadUrl;
                    previewUrlCache.set(cacheKey, {
                        url,
                        expiresAt: Date.now() + 4 * 60 * 1000 // Refresh before 5-min expiry
                    });
                } catch {
                    continue;
                }
            }

            if (box.isConnected && currentPad?.id === targetPadId && url) {
                const img = document.createElement('img');
                img.src = url;
                img.alt = fileName;
                img.loading = 'lazy';
                box.innerHTML = '';
                box.appendChild(img);
                box.removeAttribute('data-b2-preview');
                box.removeAttribute('data-b2-name');
            }
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

function clearPreviewCacheForPad(padId) {
    const prefix = `${padId}:`;
    for (const key of previewUrlCache.keys()) {
        if (key.startsWith(prefix)) {
            previewUrlCache.delete(key);
        }
    }
}

function bindFileEvents(root) {
    const dropzone = document.getElementById('file-dropzone');
    const fileInput = document.getElementById('file-input');
    const folderInput = document.getElementById('folder-input');

    // --- Drag & drop (files and folders) ---
    if (dropzone) {
        dropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropzone.classList.add('dragover');
        });

        dropzone.addEventListener('dragleave', () => {
            dropzone.classList.remove('dragover');
        });

        dropzone.addEventListener('drop', async (e) => {
            e.preventDefault();
            dropzone.classList.remove('dragover');

            if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
                const entries = [];
                for (const item of e.dataTransfer.items) {
                    const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
                    if (entry) entries.push(entry);
                }

                const hasDirectory = entries.some((entry) => entry.isDirectory);
                if (hasDirectory) {
                    const collectedFiles = await collectEntriesFiles(entries);
                    await handleFiles(collectedFiles, root);
                    return;
                }
            }

            handleFiles(Array.from(e.dataTransfer.files).map((f) => ({ file: f, relativePath: '' })), root);
        });
    }

    // --- File input (individual files) ---
    fileInput?.addEventListener('change', (e) => {
        const fileEntries = Array.from(e.target.files).map((f) => ({ file: f, relativePath: '' }));
        handleFiles(fileEntries, root);
        e.target.value = '';
    });

    // --- Folder input ---
    folderInput?.addEventListener('change', (e) => {
        const fileEntries = Array.from(e.target.files).map((f) => ({
            file: f,
            relativePath: f.webkitRelativePath || ''
        }));
        handleFiles(fileEntries, root);
        e.target.value = '';
    });

    // --- Folder toggle (collapse/expand) ---
    root.querySelectorAll('[data-folder-toggle]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            if (e.target.closest('.file-folder-delete-btn')) return;

            const folderName = btn.dataset.folderToggle;
            if (collapsedFolders.has(folderName)) {
                collapsedFolders.delete(folderName);
            } else {
                collapsedFolders.add(folderName);
            }
            renderFileUI(root);
        });
    });

    // --- Folder delete ---
    root.querySelectorAll('.file-folder-delete-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const folderName = btn.dataset.folderDelete;
            if (!confirm(`Delete all files in "${folderName}"?`)) return;

            try {
                const folderFiles = files.filter((f) => f.folderPath && f.folderPath.split('/')[0] === folderName);
                const b2Keys = folderFiles
                    .filter((f) => f.storageProvider === 'b2' && f.storagePath)
                    .map((f) => f.storagePath);
                const supabasePaths = folderFiles
                    .filter((f) => f.storageProvider !== 'b2' && f.storagePath)
                    .map((f) => f.storagePath);

                if (b2Keys.length > 0) {
                    await deleteFromB2(currentPad.id, b2Keys);
                }

                if (supabasePaths.length > 0) {
                    const { error: storageError } = await supabase.storage
                        .from('pad-files')
                        .remove(supabasePaths);

                    if (storageError) throw storageError;
                }

                files = files.filter((f) => !(f.folderPath && f.folderPath.split('/')[0] === folderName));
                collapsedFolders.delete(folderName);
                await saveFiles();
                renderFileUI(root);
                showToast(`Folder "${folderName}" deleted`, 'success');
            } catch (err) {
                showToast(err.message || 'Failed to delete folder', 'error');
                console.error(err);
            }
        });
    });

    // --- Download buttons ---
    root.querySelectorAll('.file-download-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const idx = parseInt(btn.dataset.index, 10);
            const file = files[idx];
            if (!file) return;

            const originalHtml = btn.innerHTML;
            btn.disabled = true;

            try {
                if (file.storageProvider === 'b2' && file.storagePath) {
                    const accessToken = await getAuthAccessToken();
                    if (!accessToken) throw new Error('Please sign in again to download files');

                    const res = await fetch('/api/b2-presign', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${accessToken}`
                        },
                        body: JSON.stringify({
                            action: 'download',
                            padId: currentPad.id,
                            storageKey: file.storagePath,
                            fileName: file.name,
                            inline: false
                        })
                    });

                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data?.downloadUrl) {
                        throw new Error(data?.error || 'Download failed');
                    }

                    const a = document.createElement('a');
                    a.href = data.downloadUrl;
                    a.download = file.name;
                    a.rel = 'noopener';
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                } else if (file.storagePath) {
                    const { data, error } = await supabase.storage
                        .from('pad-files')
                        .download(file.storagePath);

                    if (error) throw error;

                    const url = URL.createObjectURL(data);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = file.name;
                    a.click();
                    URL.revokeObjectURL(url);
                }
            } catch (err) {
                showToast(err.message || 'Download failed', 'error');
                console.error(err);
            } finally {
                btn.disabled = false;
                btn.innerHTML = originalHtml;
            }
        });
    });

    // --- Delete buttons (individual file) ---
    root.querySelectorAll('.file-delete-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const idx = parseInt(btn.dataset.index, 10);
            const file = files[idx];
            if (!file) return;

            try {
                if (file.storageProvider === 'b2' && file.storagePath) {
                    await deleteFromB2(currentPad.id, [file.storagePath]);
                    previewUrlCache.delete(`${currentPad.id}:${file.storagePath}`);
                } else if (file.storagePath) {
                    const { error: storageError } = await supabase.storage
                        .from('pad-files')
                        .remove([file.storagePath]);

                    if (storageError) throw storageError;
                }

                files.splice(idx, 1);
                await saveFiles();
                renderFileUI(root);
                showToast('File deleted', 'success');
            } catch (err) {
                showToast(err.message || 'Failed to delete file', 'error');
                console.error(err);
            }
        });
    });
}

/**
 * Recursively collect all files from DataTransferEntry items (for drag-and-drop folder support).
 */
async function collectEntriesFiles(entries) {
    const result = [];

    async function readEntry(entry, parentPath) {
        if (entry.isFile) {
            const file = await new Promise((resolve, reject) => {
                entry.file(resolve, reject);
            });
            result.push({
                file,
                relativePath: parentPath ? `${parentPath}/${file.name}` : file.name
            });
        } else if (entry.isDirectory) {
            const dirPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
            const dirReader = entry.createReader();

            let allEntries = [];
            let batch;
            do {
                batch = await new Promise((resolve, reject) => {
                    dirReader.readEntries(resolve, reject);
                });
                allEntries = allEntries.concat(batch);
            } while (batch.length > 0);

            for (const child of allEntries) {
                await readEntry(child, dirPath);
            }
        }
    }

    for (const entry of entries) {
        await readEntry(entry, '');
    }

    return result;
}

/**
 * Handle file uploads. Each entry is { file: File, relativePath: string }.
 */
async function handleFiles(fileEntries, root) {
    if (!fileEntries || fileEntries.length === 0) return;

    const profile = getCurrentProfile();
    if (!profile || !currentPad) return;

    const accessToken = await getAuthAccessToken();
    if (!accessToken) {
        showToast('Session expired — please sign in again', 'error');
        return;
    }

    const useB2 = await ensureB2Status();
    const activeLimit = useB2 ? MAX_B2_FILE_SIZE : MAX_SUPABASE_FILE_SIZE;
    const activeLimitLabel = useB2 ? '500MB' : '50MB';

    const total = fileEntries.length;
    let processed = 0;
    let succeeded = 0;

    showUploadProgress(0, `Preparing ${total} file${total !== 1 ? 's' : ''}…`);

    for (let i = 0; i < fileEntries.length; i++) {
        const entry = fileEntries[i];
        const file = entry.file;
        const relativePath = entry.relativePath || '';

        if (file.size > activeLimit) {
            showToast(`${file.name} exceeds ${activeLimitLabel} limit`, 'warning');
            processed++;
            updateUploadProgress(Math.round((processed / total) * 100), `Skipped ${file.name}`);
            continue;
        }

        if (file.name.startsWith('.')) {
            processed++;
            updateUploadProgress(Math.round((processed / total) * 100), `Skipped ${file.name}`);
            continue;
        }

        try {
            let fileRecord = null;
            const folderPath = relativePath
                ? relativePath.split('/').slice(0, -1).join('/')
                : '';

            const onProgress = (loadedBytes, totalBytes) => {
                const fileFraction = totalBytes > 0 ? loadedBytes / totalBytes : 1;
                const overallPercent = Math.min(99, Math.round(((processed + fileFraction) / total) * 100));
                const filePercent = totalBytes > 0 ? Math.round(fileFraction * 100) : 100;
                const label = total === 1
                    ? `Uploading ${file.name} (${filePercent}% · ${formatFileSize(loadedBytes)} / ${formatFileSize(totalBytes)})`
                    : `File ${i + 1}/${total} · ${file.name} (${filePercent}%)`;
                updateUploadProgress(overallPercent, label);
            };

            let fallbackToSupabase = !useB2;

            if (useB2) {
                try {
                    const storageKey = await uploadToB2(file, currentPad.id, accessToken, onProgress);
                    fileRecord = {
                        name: file.name,
                        type: file.type,
                        size: file.size,
                        storageProvider: 'b2',
                        storagePath: storageKey,
                        url: null,
                        folderPath: folderPath || null,
                        relativePath: relativePath || null,
                        uploadedAt: new Date().toISOString(),
                        uploadedBy: profile.id
                    };
                } catch (b2Err) {
                    if (b2Err.notConfigured) {
                        b2Configured = false;
                        updateStorageHint(false);
                        if (file.size <= MAX_SUPABASE_FILE_SIZE) {
                            fallbackToSupabase = true;
                        } else {
                            throw new Error('Backblaze B2 is not configured for files over 50MB');
                        }
                    } else {
                        throw b2Err;
                    }
                }
            }

            if (fallbackToSupabase) {
                onProgress(0, file.size);
                const uploaded = await uploadToSupabase(file, currentPad.id);
                fileRecord = {
                    name: file.name,
                    type: file.type,
                    size: file.size,
                    storageProvider: 'supabase',
                    storagePath: uploaded.storagePath,
                    url: uploaded.url,
                    folderPath: folderPath || null,
                    relativePath: relativePath || null,
                    uploadedAt: new Date().toISOString(),
                    uploadedBy: profile.id
                };
            }

            if (fileRecord) {
                files.push(fileRecord);
                succeeded++;
            }
        } catch (err) {
            showToast(`Failed to upload ${file.name}: ${err.message || 'Unknown error'}`, 'error');
            console.error(err);
        }

        processed++;
        updateUploadProgress(Math.round((processed / total) * 100), `Uploaded ${processed} of ${total}…`);
    }

    await saveFiles();
    hideUploadProgress();
    renderFileUI(root);

    if (succeeded > 0) {
        showToast(`${succeeded} file${succeeded !== 1 ? 's' : ''} uploaded`, 'success');
    }
}

async function uploadToB2(file, padId, accessToken, onProgress) {
    const presignRes = await fetch('/api/b2-presign', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
            action: 'upload',
            padId,
            fileName: file.name,
            fileSize: file.size
        })
    });

    const presignData = await presignRes.json().catch(() => ({}));
    if (presignRes.status === 503 || presignData?.configured === false) {
        const err = new Error(presignData?.error || 'Backblaze B2 is not configured');
        err.notConfigured = true;
        throw err;
    }

    if (!presignRes.ok || !presignData?.uploadUrl || !presignData?.storageKey) {
        throw new Error(presignData?.error || `Upload presign failed (${presignRes.status})`);
    }

    await putFileWithProgress(presignData.uploadUrl, file, onProgress);
    return presignData.storageKey;
}

function putFileWithProgress(uploadUrl, file, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

        xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && onProgress) {
                onProgress(e.loaded, e.total);
            }
        };

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                if (onProgress) onProgress(file.size, file.size);
                resolve();
            } else {
                reject(new Error(`B2 upload failed (${xhr.status})`));
            }
        };

        xhr.onerror = () => {
            reject(new Error('Upload blocked — verify Backblaze B2 CORS rules allow PUT from this site'));
        };

        xhr.send(file);
    });
}

async function uploadToSupabase(file, padId) {
    const ext = file.name.split('.').pop() || 'bin';
    const safeName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
    const storagePath = `${padId}/${safeName}`;

    const { error: uploadError } = await supabase.storage
        .from('pad-files')
        .upload(storagePath, file, {
            cacheControl: '3600',
            upsert: false
        });

    if (uploadError) throw uploadError;

    let url = null;
    if (IMAGE_TYPES.includes(file.type)) {
        const { data: urlData } = supabase.storage
            .from('pad-files')
            .getPublicUrl(storagePath);
        url = urlData?.publicUrl || null;
    }

    return { storagePath, url };
}

async function deleteFromB2(padId, keys) {
    const accessToken = await getAuthAccessToken();
    if (!accessToken) {
        throw new Error('Session expired — please sign in again');
    }

    const res = await fetch('/api/b2-delete', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ padId, keys })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data?.error || 'Failed to delete file from Backblaze B2');
    }
    return data;
}

async function getAuthAccessToken() {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || null;
}

function showUploadProgress(percent, text) {
    const container = document.getElementById('upload-progress');
    if (!container) return;
    container.classList.remove('hidden');
    updateUploadProgress(percent, text);
}

function updateUploadProgress(percent, text) {
    const bar = document.getElementById('upload-progress-bar');
    const textEl = document.getElementById('upload-progress-text');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (textEl) textEl.textContent = text;
}

function hideUploadProgress() {
    const container = document.getElementById('upload-progress');
    if (container) container.classList.add('hidden');
}

async function saveFiles() {
    if (!currentPad) return;

    const content = { files };

    const { error } = await supabase
        .from('pads')
        .update({ content })
        .eq('id', currentPad.id);

    if (error) {
        showToast('Failed to save file list', 'error');
        console.error(error);
    }

    currentPad.content = content;
}

function formatFileSize(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let size = bytes;
    while (size >= 1024 && i < units.length - 1) {
        size /= 1024;
        i++;
    }
    return `${size.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
}

function escapeAttr(str) {
    return (str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
