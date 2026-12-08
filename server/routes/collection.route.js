import express from 'express';

import { retired } from '../helpers/require-auth.js';

const router = express.Router();
const gone = retired('The collections API has been retired.');

router.all('/', gone);
router.all('/*splat', gone);

export default router;
