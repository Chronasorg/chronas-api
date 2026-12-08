import Joi from 'joi';

export default {
  // PUT /v1/metadata/:metadataId/addLink and /removeLink
  updateLink: {
    body: Joi.object({
      linkedItemKey1: Joi.string().required(),
      linkedItemKey2: Joi.string().required(),
      linkedItemType1: Joi.string().required(),
      linkedItemType2: Joi.string().required()
    }),
    params: Joi.object({
      metadataId: Joi.string().required()
    })
  },

  // POST /v1/auth/login
  login: {
    body: Joi.object({
      email: Joi.string().required(),
      password: Joi.string().required()
    })
  }
};
