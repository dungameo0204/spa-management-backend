const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const storage = require('../src/utils/skinImageStorage');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
async function main() {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rosa-storage-test-'));
    process.env.UPLOAD_ROOT = temp;
    try {
        for (const value of ['../escape', '/etc/passwd', 'C:\\private', 'tenants/../secret', 'tenants//secret']) {
            assert.throws(() => storage.resolveFile(value), error => error.status === 404);
        }
        const directory = await storage.createTemp();
        const file = path.join(directory, 'test');
        await fs.writeFile(file, png);
        const input = { path: file, mimetype: 'image/png', originalname: '../test.png' };
        assert.equal((await storage.validateFile(input)).ext, 'png');
        assert.equal((await storage.validateFile(input)).originalname, 'test.png');
        await assert.rejects(storage.validateFile({ ...input, mimetype: 'image/jpeg' }), /không khớp/);
        // JPEG with trailing metadata bytes (common on phones/Zalo) and image/jpg alias
        const jpgFile = path.join(directory, 'phone.jpg');
        await fs.writeFile(jpgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9, 0x00, 0x00]));
        assert.equal((await storage.validateFile({ path: jpgFile, mimetype: 'image/jpg', originalname: 'phone.jpg' })).ext, 'jpg');
        // GIF, BMP, HEIC (with octet-stream MIME fallback)
        const gifFile = path.join(directory, 'anim.gif');
        await fs.writeFile(gifFile, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'));
        assert.equal((await storage.validateFile({ path: gifFile, mimetype: 'image/gif', originalname: 'anim.gif' })).ext, 'gif');
        const heicFile = path.join(directory, 'iphone.heic');
        await fs.writeFile(heicFile, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\x00\x00\x00\x00mif1heic', 'ascii')]));
        assert.equal((await storage.validateFile({ path: heicFile, mimetype: 'application/octet-stream', originalname: 'iphone.heic' })).ext, 'heic');
        assert.equal(storage.validateBuffer({ buffer: png, mimetype: 'image/png', originalname: 'mem.png' }).ext, 'png');
        await storage.ensureDir('tenants/1/customers/2/3');
        await storage.writeBuffer(png, 'tenants/1/customers/2/3/direct.png');
        assert.ok((await fs.stat(storage.resolveFile('tenants/1/customers/2/3/direct.png'))).size === png.length);
        await fs.writeFile(file, '<svg onload="alert(1)"></svg>');
        await assert.rejects(storage.validateFile(input), /không khớp/);
        await storage.cleanup(directory);
        await assert.rejects(storage.cleanup(temp), /không hợp lệ/);
        const old = await storage.createTemp();
        const recent = await storage.createTemp();
        const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await fs.utimes(old, yesterday, yesterday);
        await storage.cleanupStale();
        await assert.rejects(fs.stat(old), error => error.code === 'ENOENT');
        assert.ok((await fs.stat(recent)).isDirectory());
        await storage.cleanup(recent);
        console.log('PASS: storage traversal guards, signatures/MIME, temporary cleanup ownership and stale cleanup.');
    } finally {
        // Exact directory was created above and contains test fixtures only.
        await fs.rm(temp, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });