'use strict';
const express = require('express');

const router = express.Router();
router.use(require('./public'));
router.use(require('./auth'));
router.use(require('./billing'));
router.use(require('./certificates')); // before ./student, which owns /applications/:id/:action
router.use(require('./student'));
router.use(require('./learn'));
router.use('/teach', require('./teach'));
router.use('/admin', require('./admin'));

module.exports = router;
