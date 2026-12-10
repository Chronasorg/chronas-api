import Joi from 'joi';

// How getLinked lists a linked item: 'a' on the map, 'e' in the media, 'b' on both.
const linkType = Joi.string().valid('a', 'e', 'b');

export default {
  // PUT /v1/metadata/:metadataId/addLink and /removeLink
  updateLink: {
    body: Joi.object({
      linkedItemKey1: Joi.string().required(),
      linkedItemKey2: Joi.string().required(),
      linkedItemType1: Joi.string().required(),
      linkedItemType2: Joi.string().required(),
      // Optional: type1 is how item 2 is listed for item 1, type2 how item 1
      // is listed for item 2. The defaults are in updateLinkAtom; removeLink
      // accepts and ignores them.
      type1: linkType,
      type2: linkType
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
