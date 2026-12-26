'use strict';

const { badRequest } = require('./errors');

// Small explicit validators: every failure is a 400 VALIDATION_ERROR in the
// shared error format, naming the offending field.
function requireObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }
  return body;
}

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw badRequest(`Field "${field}" is required and must be a non-empty string`);
  }
  return value;
}

function optionalString(body, field) {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`Field "${field}" must be a string`);
  return value;
}

function requireLatLng(body, latField = 'lat', lngField = 'lng') {
  const lat = body[latField];
  const lng = body[lngField];
  if (typeof lat !== 'number' || lat < -90 || lat > 90) {
    throw badRequest(`Field "${latField}" must be a number between -90 and 90`);
  }
  if (typeof lng !== 'number' || lng < -180 || lng > 180) {
    throw badRequest(`Field "${lngField}" must be a number between -180 and 180`);
  }
  return { lat, lng };
}

function latLngOrNull(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw badRequest(`Field "${field}" must be an object with lat and lng`);
  return requireLatLng(value);
}

function requireInt(body, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = body[field];
  if (!Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`Field "${field}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

module.exports = { requireObject, requireString, optionalString, requireLatLng, latLngOrNull, requireInt };
