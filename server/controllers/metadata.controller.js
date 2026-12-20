import httpStatus from 'http-status';

import APIError from '../helpers/APIError.js';
import passError from '../helpers/pass-error.js';
import { publicCacheControl } from '../helpers/edge-cache.js';
import Metadata from '../models/metadata.model.js';
import Marker from '../models/marker.model.js';
import { config } from '../../config/config.js';
import * as linksStore from '../models/dynamo/links-store.js';

import userCtrl from './user.controller.js';
import revisionCtrl from './revision.controller.js';
import { metadataListParams, linkedSourceParam, MAX_YEAR } from '../helpers/read-params.js';


const linkedTypeAccessor = {
  m: 0,
  markers: 0,
  marker: 0,
  area: 1,
  me: 1,
  metadata: 1
};

const nameAccByAEtype = {
  ruler: 0,
  culture: 0,
  capital: 0,
  religion: 0,
  religionGeneral: 0
};

const wikiAccByAEtype = {
  ruler: 2,
  culture: 2,
  capital: 0,
  religion: 2,
  religionGeneral: 2
};

const iconAccByAEtype = {
  ruler: 3,
  culture: 3,
  capital: 1,
  religion: 4,
  religionGeneral: 3
};

/**
 * Load metadata and append to req.
 */
function load(req, res, next, id) {
  // Links live in the links store (chronas-links), not in a "links" document:
  // getLinked and updateLinkAtom read and write it directly.
  if (id === 'links') {
    req.entity = { _id: 'links', data: {} };
    return next();
  }

  Metadata.get(id, req.method)
    .then((metadata) => {
      req.entity = metadata;
      return next();
    })
    .catch((e) => {
      // Only a missing item is a 404 (or an empty a_ placeholder); throttling
      // or an outage is a 5xx, and must not be edge-cached as empty data.
      if (e.status !== httpStatus.NOT_FOUND) return next(e);
      if ((id || '').substr(0, 2) === 'a_') {
        req.entity = {
          _id: id,
          data: {
            influence: []
          }
        };
        return next();
      } else {
        res.status(httpStatus.NOT_FOUND).json({
          message: e.isPublic ? e.message : httpStatus[e.status],
          stack: config.env === 'development' ? e.stack : {}
        });
      }
    });
}

/**
 * Get metadata
 * @returns {Metadata}
 */
function get(req, res) {
  res.set('Cache-Control', publicCacheControl(3600, 86400));
  return res.json(req.entity);
}

/**
 * Create new metadata
 * @property {string} req.body.key - The key of metadata.
 * @property {string} req.body.data - The data of metadata.
 * @returns {Metadata}
 */
function create(req, res, next) {
  Metadata.findById(req.body._id)
    .exec()
    .then((foundMetadata) => {
      if (foundMetadata && !req.body.parentId) {
        // const err = new APIError('This id already exists!', 400)
        return res.status(400).send();
        // next(err)
      } else if (foundMetadata && req.body.parentId) {
        createNodeOne(foundMetadata, req, res, next);
      } else {
        const metadata = new Metadata({
          _id: req.body._id,
          coo: req.body.coo,
          data: req.body.data,
          wiki: req.body.wiki,
          type: req.body.type,
          subtype: req.body.subtype,
          year: req.body.year
        });

        metadata.save({ checkKeys: false })
          .then(savedMetadata => res.json(savedMetadata))
          .catch(e => next(e));
      }
    })
    .catch(e => next(e));
}

function createNodeOne(metadata, req, res, next) {
  const { parentId } = req.body;
  const { childId } = req.body;
  const { childValue } = req.body;

  if (typeof metadata.data[parentId] !== 'undefined' &&
    typeof metadata.data[parentId][childId] !== 'undefined') {
    res.status(400).send('This entity already exists.');
  }

  if (typeof parentId !== 'undefined' &&
    typeof childId !== 'undefined' &&
    typeof metadata.data[parentId] !== 'undefined' &&
    typeof metadata.data[parentId][childId] === 'undefined' &&
    typeof childValue !== 'undefined') {
    metadata.data[parentId][childId] = childValue;
    metadata.markModified('data');
  }

  metadata.save()
    .then(() => res.json({}))
    .catch(e => next(e));
}

/**
 * Update existing metadata
 * @property {string} req.body.key - The key of metadata.
 * @property {string} req.body.data - The data of metadata.
 * @returns {Metadata}
 */
function update(req, res, next, fromRevision = false) {
  const metadata = req.entity;
  if (!fromRevision) {
    // The id is the storage key: changing it would overwrite another document.
    if (typeof req.body._id !== 'undefined' && req.body._id !== metadata._id) {
      return next(new APIError('The _id of a metadata entry cannot be changed', httpStatus.BAD_REQUEST, true));
    }
    if (typeof req.body.type !== 'undefined' && req.body.type !== metadata.type && !(req.auth && req.auth.privilege >= 5)) {
      return next(new APIError('Unauthorized. Changing the type needs admin privileges.', httpStatus.UNAUTHORIZED, true));
    }
  }
  if (typeof req.body.coo !== 'undefined') metadata.coo = req.body.coo;
  if (typeof req.body.data !== 'undefined') metadata.data = req.body.data;
  if (typeof req.body.type !== 'undefined') metadata.type = req.body.type;
  if (typeof req.body.subtype !== 'undefined') metadata.subtype = req.body.subtype;
  if (typeof req.body.year !== 'undefined') metadata.year = req.body.year;
  if (typeof req.body.wiki !== 'undefined') metadata.wiki = req.body.wiki;
  if (typeof req.body.year !== 'undefined') metadata.year = req.body.year;
  if (typeof req.body.score !== 'undefined') metadata.score = req.body.score;

  metadata.save()
    .then((savedMetadata) => { if (!fromRevision) res.json(savedMetadata); })
    .catch((e) => { if (!fromRevision) next(e); });
}

function updateSingle(req, res, next, from = false, resolve) {
  const fromRevision = (from === 'revision');
  const metadata = req.entity;
  const { subEntityId } = req.body;
  const { nextBody } = req.body;

  if (!fromRevision && (!subEntityId || typeof subEntityId === 'undefined' || subEntityId === 'undefined' || typeof nextBody === 'undefined' || (req.params.metadataId !== 'province' && nextBody !== -1 && _isInvalidRgb(nextBody[1])))) {
    return res.status(400).send('Malformated parameters');
  }

  req.body.prevBody = metadata.data[subEntityId] || -1;

  if (nextBody === -1) {
    // remove attribute again
    delete metadata.data[subEntityId];
  } else {
    metadata.data[subEntityId] = nextBody;
  }
  metadata.markModified('data');
  metadata.save()
    .then(() => {
      if (!fromRevision) next();
      if (resolve) {
        return resolve();
      }
    })
    .catch((e) => {
      if (!fromRevision) next(e);
      if (resolve) {
        return resolve();
      }
    });
}

function updateLink(addLink) {
  return (req, res, next) => {
    updateLinkAtom(req, res, next, addLink);
  };
}

// A link added without a type is listed on the map, as the editor of the
// former frontend sent it for everything but media.
const DEFAULT_LINK_TYPE = 'a';

/**
 * PUT /v1/metadata/links/addLink and /removeLink. `type1` says how item 2 is
 * listed in getLinked of item 1 and `type2` how item 1 is listed for item 2:
 * 'a' map, 'e' media, 'b' both (checked in param-validation.js). With one
 * of them the other is the same; with none both are 'a'. Without a type a
 * link is on neither list, which is what every link added through the API
 * was while the validation refused `type1`/`type2` (until 2026-12-09).
 */
function updateLinkAtom(req, res, next, isAddLink) {
  const { username } = req.auth;
  userCtrl.changePoints(username, 'linked', 1);

  const { linkedItemType1, linkedItemType2, linkedItemKey1, linkedItemKey2, type1, type2 } = req.body;
  const sourceRef = `${linkedTypeAccessor[linkedItemType1]}:${linkedItemKey1}`;
  const targetRef = `${linkedTypeAccessor[linkedItemType2]}:${linkedItemKey2}`;

  const linkOp = isAddLink
    ? linksStore.addLink(sourceRef, targetRef, type1 || type2 || DEFAULT_LINK_TYPE, type2 || type1 || DEFAULT_LINK_TYPE)
    : linksStore.removeLink(sourceRef, targetRef);

  linkOp.then(() => {
    revisionCtrl.addUpdateSingleRevision(req, res, next);
  }).catch((err) => {
    next(err);
  });
}

// Edge-cached like the other public metadata reads; browsers revalidate so an
// editor sees their own link changes once the edge entry is invalidated.
const linkedCacheControl = () => publicCacheControl(0, 3600);

/**
 * GET /v1/metadata/:id/getLinked checks `source` before anything is read.
 * The links come from the links store, not from the :id document, so with
 * DynamoDB links the document isn't loaded at all (before 2026-11 any :id was
 * loaded first, and a missing one answered 404 before `source` was checked).
 */
function checkLinkedSource(req, res, next) {
  try {
    linkedSourceParam(req.query);
  } catch (e) {
    return next(e);
  }
  return next();
}

function loadForLinked(req, res, next) {
  req.entity = { _id: 'links', data: {} };
  return next();
}

function getLinked(req, res, next) {
  let sourceItem;
  try {
    sourceItem = linkedSourceParam(req.query);
  } catch (e) {
    return next(e);
  }

  if (!sourceItem) return res.status(400).send('query parameter "source" is required in the form of 0:markerId or 1:metadataId.');

  linkedItems(sourceItem).then((resObj) => {
    res.set('Cache-Control', linkedCacheControl());
    return res.json(resObj);
  }).catch(e => passError(req, res, next, e));
}

// The 18 languages of the app (chronas-frontend SUPPORTED_LANGUAGES); the
// Wikidata import stores names in these only (decision of 2026-12-16).
const LINKED_NAME_LANGUAGES = ['ar', 'ca', 'de', 'el', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'nl', 'pl', 'pt', 'ru', 'sv', 'tr', 'vi', 'zh'];
// Longest name per language; a longer one is left out, not cut.
const MAX_LINKED_NAME_LENGTH = 200;
// Longest picture address.
const MAX_IMG_LENGTH = 1000;
const WIKIDATA_ID = /^Q[1-9][0-9]{0,11}$/;
const ORIGINS = ['wikidata'];
// Pictures come from Wikimedia only (decision of 2026-12-16).
const IMG_HOSTS = ['upload.wikimedia.org'];

const isText = (value, maxLength) => typeof value === 'string'
  && value.trim() !== '' && value.length <= maxLength;

function isPictureAddress(value) {
  if (!isText(value, MAX_IMG_LENGTH)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && IMG_HOSTS.includes(url.hostname)
    && url.port === '' && url.username === '' && url.password === ''
    && url.href === value;
}

/**
 * The fields a linked marker has on top of today's shape (issue #17): `ln`
 * (language code -> name, the app's languages only), `end` (the end year of
 * any marker type that has one, e.g. of a city; for a person the year of
 * death), `wd` (Wikidata id), `origin` ("wikidata") and `img` (picture address on
 * upload.wikimedia.org over https). A field the item lacks, or holds in
 * another form or out of range, is left out, so a marker without them is
 * answered as before. Not `names`: markers use it for the names of a city.
 */
export function linkedMarkerExtras(feature) {
  const extras = {};
  const { ln, end, wd, origin, img } = feature;
  if (ln && typeof ln === 'object' && !Array.isArray(ln)) {
    const names = {};
    for (const lang of LINKED_NAME_LANGUAGES) {
      if (Object.prototype.hasOwnProperty.call(ln, lang) && isText(ln[lang], MAX_LINKED_NAME_LENGTH)) {
        names[lang] = ln[lang];
      }
    }
    if (Object.keys(names).length > 0) extras.ln = names;
  }
  if (Number.isInteger(end) && Math.abs(end) <= MAX_YEAR) extras.end = end;
  if (typeof wd === 'string' && WIKIDATA_ID.test(wd)) extras.wd = wd;
  if (ORIGINS.includes(origin)) extras.origin = origin;
  if (isPictureAddress(img)) extras.img = img;
  return extras;
}

/**
 * The items linked to `sourceItem` ("0:<markerId>" or "1:<metadataId>"), as
 * getLinked answers: `map` holds those linked as 'a' or 'b', `media` those
 * linked as 'e' or 'b'. Also used by the area replace, which has no response
 * to write to.
 */
function linkedItems(sourceItem) {
  const MAPIDS = ['a', 'b'];
  const MEDIAIDS = ['e', 'b'];

  return linksStore.getLinked(sourceItem).then((result) => {
    const resObj = { map: [], media: [] };
    if (result.markers.length === 0 && result.metadata.length === 0) return resObj;
    const { markers: linkedMarkers, metadata: linkedMetadata } = result;

    const idTypeObj = {};
    const markerIdList = [...new Set(linkedMarkers.map((el) => {
      idTypeObj[el[0]] = el[1];
      return el[0];
    }))];

    const metadataAeList = linkedMetadata.filter(el => (el[0].indexOf('ae|') > -1)).map((el) => {
      idTypeObj[el[0]] = el[1];
      const aeArr = el[0].split('|');
      return aeArr;
    }) || [];

    const metadataIdList = [...new Set(linkedMetadata.map((el) => {
      idTypeObj[el[0]] = el[1];
      return el[0];
    }))];

    const allMetadataIds = [...new Set(metadataIdList.concat(metadataAeList.map(el => el[1])))];

    // Complete reads: a key DynamoDB leaves unprocessed after the retries
    // fails the request (500, no-store) instead of answering a story with
    // entries missing that the edge would cache (Kiro, api-import-full).
    return Metadata.findByIdsComplete(allMetadataIds, { consistent: false })
      .then((metadataPre) => {
        const metadata = metadataPre.filter(el => !metadataAeList.map(el => el[1]).includes(el._id)) || [];
        const aeEntities = [];
        metadataAeList.forEach((el) => {
          const metaDataItem = metadataPre.find(mEl => mEl._id === el[1]);
          const metaData = metaDataItem ? metaDataItem.data[el[2]] : null;
          if (metaData) {
            aeEntities.push({
              properties: {
                n: metaData[nameAccByAEtype[el[1]]],
                w: metaData[wikiAccByAEtype[el[1]]],
                t: `${el[0]}|${el[1]}`,
                i: metaData[iconAccByAEtype[el[1]]],
                aeId: el.join('|'),
                ct: 'area'
              },
              geometry: {},
              type: 'Feature'
            });
          }
        });

        return Marker.findByIdsComplete(markerIdList, { consistent: false })
          .then((markers) => {
            const fullList = aeEntities.concat((markers || []).map(feature => ({
              properties: {
                n: feature.name || (feature.data || {}).title || feature.name,
                w: feature._id,
                y: feature.year,
                t: feature.type,
                f: (feature.data || {}).geojson,
                c: (feature.data || {}).content,
                src: (feature.data || {}).source,
                s: feature.score,
                ct: 'marker',
                ...linkedMarkerExtras(feature)
              },
              geometry: { coordinates: feature.coo, type: 'Point' },
              type: 'Feature'
            }))).concat(metadata.map(feature => ({
              properties: {
                n: feature.name || (feature.data || {}).title || feature._id,
                id: feature._id,
                w: feature.wiki || feature._id,
                s: feature.score,
                src: (feature.data || {}).source,
                y: feature.year,
                f: (feature.data || {}).geojson,
                c: (feature.data || {}).content,
                t: feature.subtype || feature.type,
                ct: 'metadata'
              },
              geometry: { coordinates: feature.coo, type: 'Point' },
              type: 'Feature'
            })));

            fullList.forEach((el) => {
              if (MAPIDS.includes(idTypeObj[el.properties.aeId || el.properties.id || el.properties.w])) {
                resObj.map.push(el);
              }
              if (MEDIAIDS.includes(idTypeObj[el.properties.aeId || el.properties.id || el.properties.w])) {
                resObj.media.push(el);
              }
            });

            return resObj;
          });
      });
  });
}

/**
 * Get metadata list.
 * @property {number} req.query.offset - Number of metadata to be skipped.
 * @property {number} req.query.length - Limit number of metadata to be returned.
 * @returns {Metadata[]}
 */
function list(req, res, next) {
  let params;
  try {
    params = metadataListParams(req.query);
  } catch (e) {
    return next(e);
  }
  const { start, end, sort, order, filter, fList, locale, type, subtype, year, delta, wiki, search, mustGeo, discover } = params;

  Metadata.list({ start, end, sort, order, mustGeo, filter, fList, locale, type, subtype, year, delta, wiki, search, discover })
    .then((metadata) => {
      if (fList) {
        res.set('Cache-Control', publicCacheControl(3600, 86400));
      } else if (type === 'e') {
        res.set('Cache-Control', publicCacheControl(1800, 43200));
      } else {
        res.set('Cache-Control', publicCacheControl(300, 3600));
      }
      res.json(metadata);
    })
    .catch(e => next(e));
  return undefined;
}

/**
 * Delete metadata.
 * @returns {Metadata}
 */
function remove(req, res, next, fromRevision = false) {
  const metadata = req.entity;
  metadata.deleteOne()
    .then((deletedMarker) => {
      if (!fromRevision) {
        res.json(deletedMarker);
      }
    })
    .catch(e => next(e));
}

function defineEntity(req, res, next) {
  req.resource = 'metadata';
  next();
}

function _isInvalidRgb(rgb) {
  const rxValidRgb = /([R][G][B][A]?[(]\s*([01]?[0-9]?[0-9]|2[0-4][0-9]|25[0-5])\s*,\s*([01]?[0-9]?[0-9]|2[0-4][0-9]|25[0-5])\s*,\s*([01]?[0-9]?[0-9]|2[0-4][0-9]|25[0-5])(\s*,\s*((0\.[0-9]{1})|(1\.0)|(1)))?[)])/i;

  if (rxValidRgb.test(rgb)) {
    return false;
  } else {
    return true;
  }
}

export default { defineEntity, checkLinkedSource, loadForLinked, getLinked, linkedItems, load, get, updateLink, updateLinkAtom, create, update, updateSingle, list, remove };
