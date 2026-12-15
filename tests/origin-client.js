'use strict';
// Test shim for the browser-held origin. Production never stores a visitor's coordinates: the browser
// POSTs them with each discovery request. Older tests describe journeys as "send my location, then ask
// for the result"; this wrapper keeps that vocabulary in memory (like the browser does) and turns it
// into the real POST /smart-match/result body. Nothing here touches the server except the real request.
function withBrowserOrigin(client) {
  let origin = null;
  let freshNext = false;
  return Object.assign({}, client, {
    get origin() { return origin; },
    async request(path, body, ...rest) {
      if (path === '/smart-match/location') {
        if (body && body.status === 'fallback') origin = { demo: true };
        else if (body && typeof body.latitude === 'number' && typeof body.longitude === 'number') {
          origin = { latitude: body.latitude, longitude: body.longitude };
          if (typeof body.accuracy === 'number') origin.accuracy = body.accuracy;
        } else return { status: 400, location: null, html: '' };
        freshNext = true;
        return { status: 204, location: null, html: '' };
      }
      if (path === '/smart-match/result' || path.indexOf('/smart-match/result?') === 0) {
        const payload = Object.assign({}, origin || { demo: true }, body || {});
        if (freshNext && payload.fresh === undefined) payload.fresh = true;
        // Without a Google key the server offers a recovery state; older journeys that exercise the
        // curated catalogue make the user's explicit "Use demo merchants" choice here.
        if (!process.env.GOOGLE_PLACES_API_KEY && payload.demoMerchants === undefined) payload.demoMerchants = true;
        freshNext = false;
        return client.request('/smart-match/result', payload, ...rest);
      }
      return client.request(path, body, ...rest);
    }
  });
}
module.exports = { withBrowserOrigin };
