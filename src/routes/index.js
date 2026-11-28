'use strict';
const express = require('express');

const router = express.Router();
router.use(require('./public'));
router.use(require('./auth'));
router.use(require('./student'));
router.use('/teach', require('./teach'));
router.use('/admin', require('./admin'));

module.exports = router;
