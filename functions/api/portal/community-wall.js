import {verifiedPortalSession} from './[[path]].js';
import {wallRequest} from '../../_lib/community-wall-http.mjs';

export function onRequest(context) {
  return wallRequest(context, verifiedPortalSession);
}
