import httpStatus from 'http-status';

import Marker from '../models/marker.model.js';
import { APIError } from '../../server/helpers/APIError.js';
import { config } from '../../config/config.js';
import { publicCacheControl } from '../helpers/edge-cache.js';
import * as linksStore from '../models/dynamo/links-store.js';
import { markerListParams } from '../helpers/read-params.js';

/**
 * Load marker and append to req.
 */
async function load(req, res, next, id) {
  try {
    const marker = await Marker.get(id);
    req.entity = marker;
    return next();
  } catch (e) {
    // Only a missing marker is a 404; throttling or an outage is a 5xx.
    if (e.status !== httpStatus.NOT_FOUND) return next(e);
    res.status(httpStatus.NOT_FOUND).json({
      message: e.isPublic ? e.message : httpStatus[e.status],
      stack: config.env === 'development' ? e.stack : {}
    });
  }
}

/**
 * Get marker
 * @returns {Marker}
 */
function get(req, res) {
  return res.json(req.entity);
}

const duplicateError = () => new APIError('A marker with this wiki already exists!', 400);

/**
 * POST /v1/markers with an id that is taken answers 400. This runs before the
 * revision middleware, so a refused create writes no CREATE revision either.
 */
function refuseDuplicate(req, res, next) {
  const markerId = decodeURIComponent(req.body._id || req.body.wiki);
  Marker.findById(markerId)
    .lean()
    .exec()
    .then(duplicatedMarker => next(duplicatedMarker ? duplicateError() : undefined))
    .catch(e => next(e));
}

/**
 * Create new marker
 * @property {string} req.body.name - The markername of marker.
 * @property {string} req.body.privilege - The privilege of marker.
 * @returns {Marker}
 */
function create(req, res, next, fromRevision = false) {
  const markerId = decodeURIComponent(req.body._id || req.body.wiki);
  Marker.findById(markerId)
    .lean()
    .exec()
    .then((duplicatedMarker) => {
      // Without the return the marker was overwritten after the 400 (until 2026-12-09).
      if (duplicatedMarker) return next(duplicateError());

      const marker = new Marker({
        _id: markerId,
        name: req.body.name,
        coo: req.body.coo,
        coo2: req.body.coo2,
        type: req.body.type,
        year: req.body.year,
        capital: req.body.capital,
        html: req.body.html,
        partOf: req.body.partOf,
        end: req.body.end,
        names: req.body.names
      });

      marker.save()
        .then((savedMarker) => {
          if (!fromRevision) {
            res.json(savedMarker);
          }
        })
        .catch(e => next(e));
    })
    .catch(e => next(e));
}

/**
 * Update existing marker
 * @property {string} req.body.name - The name of marker.
 * @property {string} req.body.privilege - The privilege of marker.
 * @returns {Marker}
 */
function update(req, res, next, fromRevision = false) {
  const marker = req.entity;
  if (typeof req.body.name !== 'undefined') marker.name = req.body.name;
  if (typeof req.body.coo !== 'undefined') marker.coo = req.body.coo;
  if (typeof req.body.coo2 !== 'undefined') marker.coo2 = req.body.coo2;
  if (typeof req.body.type !== 'undefined') marker.type = req.body.type;
  if (typeof req.body.year !== 'undefined') marker.year = req.body.year;
  if (typeof req.body.capital !== 'undefined') marker.capital = req.body.capital;
  if (typeof req.body.partOf !== 'undefined') marker.partOf = req.body.partOf;
  if (typeof req.body.html !== 'undefined') marker.html = req.body.html;
  if (typeof req.body.end !== 'undefined') marker.end = req.body.end;
  if (typeof req.body.names !== 'undefined') marker.names = req.body.names;

  const newId = decodeURIComponent(req.body.wiki || req.body._id);
  if (typeof newId !== 'undefined' && newId !== 'undefined' && newId !== marker._id) {
    const oldId = marker._id;
    marker._id = newId;
    // changing wiki (id!)
    // migrate links
    // create copy and remove old

    const markerNew = new Marker({
      _id: marker._id,
      name: marker.name,
      coo: marker.coo,
      coo2: marker.coo2,
      type: marker.type,
      year: marker.year,
      capital: marker.capital,
      html: marker.html,
      partOf: marker.partOf,
      end: marker.end,
      names: marker.names
    });

    markerNew.save()
      .then((savedMarker) => {
        Marker.get(oldId)
          .then((origMarker) => {
            origMarker.deleteOne()
              .then(() => {
                // Rename links: update all references from oldId to newId
                const renamePromise = linksStore.renameEntity(`0:${oldId}`, `0:${newId}`);

                renamePromise
                  .then(() => { if (!fromRevision) res.json(savedMarker); })
                  .catch(() => { if (!fromRevision) res.send('NOTOK'); });
              })
              .catch(e => next(e));
          }).catch(e => next(e));
      })
      .catch(e => next(e));
  } else {
    marker.save()
      .then((savedMarker) => {
        if (!fromRevision) {
          res.json(savedMarker);
        }
      })
      .catch(e => next(e));
  }
}

/**
 * Get marker list.
 * @property {number} req.query.offe - Number of markers to be skipped.
 * @property {number} req.query.limit - Limit number of markers to be returned.
 * @returns {Marker[]}
 */
function list(req, res, next) {
  let params;
  try {
    params = markerListParams(req.query);
  } catch (e) {
    return next(e);
  }
  const { start, length, sort, order, filter, typeArray, wikiArray, format, year, end, delta, includeMarkers, search, both } = params;
  const finalDelta = delta ? +delta : (year > 1200) ? 10 : (year > 1000) ? 20 : (year > 500) ? 30 : (year > -200) ? 20 : (year > -500) ? 50 : (year > -1000) ? 100 : (year > -1200) ? 150 : (year > -1500) ? 200 : 10;
  const migrationDelta = params.migration ? ((year > 1950) ? 1000 : (year > 1860) ? 50 : (year > 1820) ? 30 : (year > 1700) ? 20 : (year > 1500) ? 30 : (year > 1400) ? 50 : (year > 1200) ? 100 : (year > 1000) ? 250 : (year > 500) ? 300 : (year > -200) ? 200 : (year > -500) ? 250 : (year > -1000) ? 300 : (year > -1200) ? 400 : (year > -1500) ? 500 : 10) : false;

  Marker.list({ start, migrationDelta, length, sort, order, filter, delta: finalDelta, year, includeMarkers, end, typeArray, wikiArray, search, both, format })
    .then((markers) => {
      res.set('Cache-Control', publicCacheControl(300, 3600));
      res.json(markers);
    })
    .catch(e => next(e));
  return undefined;
}

/**
 * Delete marker.
 * @returns {Marker}
 */
function remove(req, res, next, fromRevision = false) {
  const marker = req.entity;
  marker.deleteOne()
    .then((deletedMarker) => {
      if (!fromRevision) {
        res.json(deletedMarker);
      }
    })
    // .then(deletedMarker => next(new APICustomResponse(`${deletedMarker} deleted successfully`, 204, true)))
    .catch(e => next(e));
}

function defineEntity(req, res, next) {
  req.resource = 'markers';
  next();
}

export default { defineEntity, load, get, refuseDuplicate, create, update, list, remove };
