import {wallRequest} from '../../_lib/community-wall-http.mjs';

export function onRequest(context) {
  return wallRequest(context);
}
