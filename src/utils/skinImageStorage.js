const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_FILES = 10;
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp',
    'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/x-icon'
]);
const MIME_ALIASES = {
    'image/jpg': 'image/jpeg',
    'image/pjpeg': 'image/jpeg',
    'image/x-png': 'image/png',
    'image/x-ms-bmp': 'image/bmp',
    'image/heic-sequence': 'image/heic',
    'image/heif-sequence': 'image/heif',
    'image/vnd.microsoft.icon': 'image/x-icon'
};
const normalizeMime = mime => {
    const clean = String(mime || '').trim().toLowerCase();
    return MIME_ALIASES[clean] || clean;
};
const error = (status, message) => Object.assign(new Error(message), { status });
const DEFAULT_UPLOAD_ROOT = 'D:\\SpaBackend\\uploads';
const root = () => {
    const configured = process.env.UPLOAD_ROOT?.trim() || DEFAULT_UPLOAD_ROOT;
    if (!path.isAbsolute(configured)) {
        throw error(503, 'Máy chủ chưa cấu hình thư mục lưu ảnh hợp lệ.');
    }
    return path.resolve(configured);
};
const resolveFile = relative => {
    if (typeof relative !== 'string' || relative.includes('\\') || relative.split('/').some(p => !p || p === '.' || p === '..')) {
        throw error(404, 'Không tìm thấy ảnh.');
    }
    const target = path.resolve(root(), relative);
    if (!target.startsWith(root() + path.sep)) throw error(404, 'Không tìm thấy ảnh.');
    return target;
};
const cleanup = async directory => {
    if (!directory) return;
    // Only request-owned temporary directories can be removed recursively.
    const temp = path.join(root(), '.tmp') + path.sep;
    if (!directory.startsWith(temp) || !/^upload-[a-zA-Z0-9_-]+$/.test(path.basename(directory))) {
        throw error(500, 'Đường dẫn tạm không hợp lệ.');
    }
    await fs.rm(directory, { recursive: true, force: true });
};
const cleanupStale = async () => {
    const temp = path.join(root(), '.tmp');
    await fs.mkdir(temp, { recursive: true });
    for (const entry of await fs.readdir(temp, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^upload-[a-zA-Z0-9_-]+$/.test(entry.name)) continue;
        const directory = path.join(temp, entry.name);
        if ((await fs.stat(directory)).mtimeMs < Date.now() - 24 * 60 * 60 * 1000) await cleanup(directory);
    }
};
const createTemp = async () => {
    const temp = path.join(root(), '.tmp');
    await fs.mkdir(temp, { recursive: true });
    return fs.mkdtemp(path.join(temp, 'upload-'));
};

// Signature/container checks only, not an image decoder or malware scanner.
const detectImageType = bytes => {
    if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
        bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' &&
        bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0) {
        return { mime: 'image/png', ext: 'png' };
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return { mime: 'image/jpeg', ext: 'jpg' };
    }
    if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
        ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) {
        return { mime: 'image/webp', ext: 'webp' };
    }
    if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
        return { mime: 'image/gif', ext: 'gif' };
    }
    if (bytes.length >= 18 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
        return { mime: 'image/bmp', ext: 'bmp' };
    }
    if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
        const brand = bytes.toString('ascii', 8, 12).toLowerCase();
        if (['avif', 'avis'].includes(brand)) return { mime: 'image/avif', ext: 'avif' };
        if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return { mime: 'image/heic', ext: 'heic' };
        if (['mif1', 'msf1', 'heif'].includes(brand)) return { mime: 'image/heif', ext: 'heif' };
    }
    if (bytes.length >= 8 && (
        (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
        (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    )) {
        return { mime: 'image/tiff', ext: 'tiff' };
    }
    if (bytes.length >= 6 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
        return { mime: 'image/x-icon', ext: 'ico' };
    }
    return null;
};

const validateFile = async file => {
    const handle = await fs.open(file.path, 'r');
    let size = 0;
    let bytes;
    try {
        const stat = await handle.stat();
        size = stat.size;
        if (!size || size > MAX_FILE_SIZE) throw error(413, 'Mỗi ảnh tối đa 10 MB.');
        const headerLen = Math.min(64, size);
        bytes = Buffer.allocUnsafe(headerLen);
        await handle.read(bytes, 0, headerLen, 0);
    } finally {
        await handle.close();
    }
    const type = detectImageType(bytes);
    const declared = normalizeMime(file.mimetype);
    const compatibleHeif = type && ((type.mime === 'image/heic' && declared === 'image/heif') || (type.mime === 'image/heif' && declared === 'image/heic'));
    const mimeOk = !declared || declared === 'application/octet-stream' || (type && (declared === type.mime || compatibleHeif));
    if (!type || !mimeOk) throw error(400, 'Nội dung file không khớp định dạng ảnh hợp lệ.');
    return { ...file, ...type, size, originalname: Array.from(path.basename(file.originalname).replace(/[\x00-\x1f\x7f]/g, '')).slice(0, 255).join('') };
};
const validateBuffer = file => {
    const buffer = file?.buffer;
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_FILE_SIZE) {
        throw error(413, 'Mỗi ảnh tối đa 10 MB.');
    }
    const header = buffer.subarray(0, Math.min(64, buffer.length));
    const type = detectImageType(header);
    const declared = normalizeMime(file.mimetype);
    const compatibleHeif = type && ((type.mime === 'image/heic' && declared === 'image/heif') || (type.mime === 'image/heif' && declared === 'image/heic'));
    const mimeOk = !declared || declared === 'application/octet-stream' || (type && (declared === type.mime || compatibleHeif));
    if (!type || !mimeOk) throw error(400, 'Nội dung file không khớp định dạng ảnh hợp lệ.');
    return { ...file, ...type, size: buffer.length, originalname: Array.from(path.basename(file.originalname || 'photo').replace(/[\x00-\x1f\x7f]/g, '')).slice(0, 255).join('') };
};
const ensureDir = async relativeDir => {
    const target = resolveFile(relativeDir);
    await fs.mkdir(target, { recursive: true });
};
const writeBuffer = async (buffer, relative) => {
    const target = resolveFile(relative);
    await fs.writeFile(target, buffer);
};
const newRelativePath = (tenant, customer, session, ext) =>
    `tenants/${tenant}/customers/${customer}/${session}/${randomUUID()}.${ext}`;
const move = async (source, relative) => {
    const target = resolveFile(relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(source, target);
};
const removeFile = relative => fs.rm(resolveFile(relative), { force: true });
module.exports = { MAX_FILES, MAX_FILE_SIZE, ALLOWED_MIME_TYPES, normalizeMime, error, root, resolveFile, cleanup, cleanupStale, createTemp, validateFile, validateBuffer, ensureDir, writeBuffer, newRelativePath, move, removeFile };