import Joi from 'joi';
import dotenv from 'dotenv';

// Local runs and tests read .env or .env.test. The Web Function gets its
// environment from the revision (infra/api-edge/web-function.sh), and
// config/bootstrap.js has put JWT_SECRET into process.env before this module
// is imported.
const envFile = process.env.NODE_ENV === 'test' ? '.env.test' : '.env';
dotenv.config({ path: envFile, quiet: true });

const envVarsSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test', 'provision')
    .default('development'),
  JWT_SECRET: Joi.string().required()
    .description('JWT Secret required to sign')
}).unknown()
  .required();

const { error, value: envVars } = envVarsSchema.validate({ ...process.env });
if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

export const config = {
  env: envVars.NODE_ENV,
  jwtSecret: envVars.JWT_SECRET
};
