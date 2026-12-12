import jwt from 'jsonwebtoken';
import httpStatus from 'http-status';
import bcrypt from 'bcryptjs';

import APIError from '../helpers/APIError.js';
import { config } from '../../config/config.js';
import User from '../models/user.model.js';
import { DUMMY_PASSWORD_HASH, isPasswordHash } from '../models/dynamo/user.dynamo.js';
import { TOKEN_LIFETIME, tokenVersionOf } from '../helpers/require-auth.js';

function displayName(user) {
  return user.username || (typeof user.name === 'string' ? user.name : (((user || {}).name || {}).first));
}

function tokenClaims(user) {
  return {
    id: user.email || user._id || user.id,
    avatar: user.avatar || user.gravatar,
    username: displayName(user),
    score: user.karma,
    lastUpdated: user.lastUpdated || user.lastLogin,
    privilege: user.privilege ? user.privilege : 1,
    subscription: user.subscription ? user.subscription : '-1',
    tv: tokenVersionOf(user)
  };
}

const authenticationError = () => new APIError('Authentication error', httpStatus.UNAUTHORIZED, true);

/**
 * Returns jwt token if valid username and password is provided
 * @param req
 * @param res
 * @param next
 * @returns {*}
 */
async function login(req, res, next) {
  // The validation requires both as strings, but lets a request through
  // whose body wasn't parsed (no JSON or form content type): no lookup then.
  const { email, password } = req.body || {};
  let user = null;
  if (typeof email === 'string') {
    try {
      user = await User.findOne({ email }).select('+password').exec();
    } catch {
      user = null;
    }
  }

  // Only an account stored under exactly this email, with a bcrypt hash, can
  // log in. Every other case (no account, no or no valid password, the email
  // in another case) answers like a wrong password, and compares with a dummy
  // hash of the same cost, so neither the answer nor its timing tells which
  // emails have an account.
  const usable = Boolean(user && email === user.email && isPasswordHash(user.password));
  let isMatch;
  try {
    isMatch = await bcrypt.compare(String(password), usable ? user.password : DUMMY_PASSWORD_HASH);
  } catch (err) {
    return next(usable ? err : authenticationError());
  }
  if (!usable || !isMatch) return next(authenticationError());

  try {
    const token = jwt.sign(tokenClaims(user), config.jwtSecret, { expiresIn: TOKEN_LIFETIME });

    user.loginCount = (Number(user.loginCount) || 0) + 1;
    await user.save();

    return res.json({
      token,
      username: displayName(user)
    });
  } catch (err) {
    return next(err);
  }
}


export default { login };
