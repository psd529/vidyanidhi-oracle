export const minimumPasswordLength = 5;
export const maximumPasswordBytes = 256;

// Pankaj logic: 5-6 digit numeric password/PIN must be accepted; longer also fine, no forced complexity.
export function validNewPassword(value) {
  return typeof value==='string' && Buffer.byteLength(value)<=maximumPasswordBytes && [...value].length>=minimumPasswordLength;
}
