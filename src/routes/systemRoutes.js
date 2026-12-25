const express = require('express');
const { getVersion } = require('../controllers/systemController');
const { readReleaseMetadata } = require('../utils/releaseMetadata');

const router = express.Router();
const release = readReleaseMetadata();
const startedAt = new Date().toISOString();

// Public endpoint: ai cũng có thể kiểm tra phiên bản máy chủ mà không cần token.
router.get('/version', getVersion(release, startedAt));

module.exports = router;
