// The estimated delay as it is typed: whole numbers only, and empty for none
export function isDelayAmount(amount) {
  return /^\d*$/.test(String(amount ?? '').trim());
}

// The amount to show: none for text that isn't a delay, which can't be published
export function getDelayAmount(delays) {
  return isDelayAmount(delays?.amount) ? Number(delays?.amount) : 0;
}
