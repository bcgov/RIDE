// A restriction as a sentence, by its id, from the number typed for it. The emails have the
// same ones, in helpers.py
const RESTRICTION_SENTENCES = {
  1: (value) => `Limited to ${value} axles`,
  2: (value) => `Height limited to ${value} m`,
  3: (value) => `Length limited to ${value} m`,
  4: (value) => `Speed limit reduced to ${value} km/h`,
  7: (value) => `Axle weight limited to ${value} kg`,
  8: (value) => `Vehicle weight limited to ${value} kg`,
  9: (value) => `Width limited to ${value} m`,
};

// The sentence when only a number was typed, otherwise the label and text as they are
export function getRestrictionText({ id, label, text }) {
  const value = String(text ?? '').trim();
  const sentence = RESTRICTION_SENTENCES[id];
  const isNumber = /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(value);
  if (!sentence || !isNumber) { return `${label} ${value}`.trim(); }

  const [whole, decimals] = value.replaceAll(',', '').split('.');
  return sentence(Number(whole).toLocaleString('en-CA') + (decimals ? `.${decimals}` : ''));
}
