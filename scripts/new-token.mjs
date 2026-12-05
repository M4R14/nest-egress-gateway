// Prints a new caller token and the SHA-256 hash that goes in the registry.
//   npm run token:new
// The token goes to the calling service (as a secret); only the hash goes in the config.
import { createHash, randomBytes } from 'node:crypto';

const token = `egt_${randomBytes(32).toString('base64url')}`;
const hash = createHash('sha256').update(token, 'utf8').digest('hex');

console.log(`token:       ${token}`);
console.log(`tokenSha256: ${hash}`);
console.log(
  "Paste the hash under callers.<name>.tokenSha256 in the registry; store the token in the caller's secrets.",
);
