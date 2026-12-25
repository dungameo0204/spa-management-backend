const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const readGit = (repositoryPath, args) => execFileSync('git', ['-C', repositoryPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
}).trim();

const readDeploymentStateVersion = (repositoryPath) => {
    try {
        const statePath = path.resolve(repositoryPath, '..', 'state', 'deployment.json');
        if (!fs.existsSync(statePath)) return null;
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        return typeof parsed.currentVersion === 'string' && parsed.currentVersion.trim()
            ? parsed.currentVersion.trim()
            : null;
    } catch (_error) {
        return null;
    }
};

const readReleaseMetadata = (env = process.env, repositoryPath = path.resolve(__dirname, '..', '..')) => {
    let version = env.DEPLOY_VERSION?.trim() || null;
    let commit = env.DEPLOY_COMMIT?.trim() || null;
    try {
        if (!version) version = readGit(repositoryPath, ['describe', '--exact-match', '--tags', 'HEAD']);
    } catch (_error) {
        // Không có tag khớp chính xác với HEAD hoặc không có thư mục .git.
    }
    try {
        if (!commit) commit = readGit(repositoryPath, ['rev-parse', 'HEAD']);
    } catch (_error) {
        // Bản release không kèm thư mục .git.
    }
    if (!version) version = readDeploymentStateVersion(repositoryPath);
    return { version: version || 'unknown', commit: commit || 'unknown' };
};

module.exports = { readReleaseMetadata };
