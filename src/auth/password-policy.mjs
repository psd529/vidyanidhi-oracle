export const minimumPasswordLength = 12;
export const maximumPasswordBytes = 256;

export function validNewPassword(value) {
  return typeof value==='string' && Buffer.byteLength(value)<=maximumPasswordBytes && [...value].length>=minimumPasswordLength;
}
