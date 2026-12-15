// @ts-check

/**
 * Deterministic pre-execution intent analyzer.
 * Parses objective, budget/quantity constraints, required outcomes, and whether personal profile fields are needed.
 *
 * @param {string} goal
 * @returns {{
 *   objective: string,
 *   category: 'research'|'form'|'booking'|'monitoring'|'navigation'|'general',
 *   constraints: { maximumPrice: number|null, currency: string|null, quantity: number|null },
 *   needsProfileFields: boolean,
 *   requiredOutcomes: string[],
 *   riskLevel: 'low'|'medium'|'high'
 * }}
 */
export function analyzeIntent(goal = '') {
  const text = String(goal || '').trim();
  const lower = text.toLowerCase();

  let category = 'general';
  if (/\b(watch|monitor|alert|notify|track price|check every)\b/.test(lower)) category = 'monitoring';
  else if (/\b(book|appointment|reserve|schedule|slot)\b/.test(lower)) category = 'booking';
  else if (/\b(fill|form|apply|submit|register|sign up|contact)\b/.test(lower)) category = 'form';
  else if (/\b(compare|find|research|best|top|cheapest|review|specs|price)\b/.test(lower)) category = 'research';
  else if (/\b(open|go to|navigate|visit)\b/.test(lower)) category = 'navigation';

  // Extract budget constraint e.g. "under HK$8,000", "below $500", "under €200"
  let maximumPrice = null;
  let currency = null;
  const priceMatch = text.match(/(?:under|below|max|less than|<=?)\s*(HK\$|US\$|\$|€|£|¥|HKD|USD|EUR|GBP)?\s*([\d,]+(?:\.\d+)?)/i);
  if (priceMatch) {
    const rawNum = Number(priceMatch[2].replace(/,/g, ''));
    if (!Number.isNaN(rawNum) && rawNum > 0) {
      maximumPrice = rawNum;
      const sym = (priceMatch[1] || '').toUpperCase();
      if (sym === 'HK$' || sym === 'HKD') currency = 'HKD';
      else if (sym === '€' || sym === 'EUR') currency = 'EUR';
      else if (sym === '£' || sym === 'GBP') currency = 'GBP';
      else if (sym === '¥') currency = 'JPY';
      else if (sym === '$' || sym === 'US$' || sym === 'USD') currency = 'USD';
    }
  }

  // Extract quantity e.g. "three laptops", "3 products", "top 5"
  let quantity = null;
  const wordToNum = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const qtyMatch = lower.match(/\b(top\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:good\s+|best\s+)?(?:items|products|laptops|options|results|flights|hotels|articles|jobs|internships)\b/);
  if (qtyMatch) {
    quantity = wordToNum[qtyMatch[2]] || Number(qtyMatch[2]) || null;
  }

  const needsProfileFields =
    category === 'form' ||
    category === 'booking' ||
    /\b(my profile|my name|my email|my address|my phone|shipping|billing|autofill|fill out)\b/.test(lower);

  const riskLevel =
    /\b(buy|purchase|pay|checkout|delete|remove account|cancel subscription|send email|submit)\b/.test(lower)
      ? 'high'
      : category === 'form' || category === 'booking'
      ? 'medium'
      : 'low';

  const requiredOutcomes = [];
  if (category === 'research') {
    requiredOutcomes.push(quantity ? `Identify ${quantity} qualifying options` : 'Identify qualifying options');
    requiredOutcomes.push('Collect key specifications or prices');
    if (/\bcompare\b/.test(lower)) requiredOutcomes.push('Compare options and recommend the best fit');
  } else if (category === 'form' || category === 'booking') {
    requiredOutcomes.push('Locate target form or booking flow');
    requiredOutcomes.push('Verify entered values before submission');
  } else if (category === 'monitoring') {
    requiredOutcomes.push('Configure page monitor with clear trigger condition');
  } else {
    requiredOutcomes.push('Complete requested browser objective and verify result');
  }

  return {
    objective: text.slice(0, 200),
    category,
    constraints: { maximumPrice, currency, quantity },
    needsProfileFields,
    requiredOutcomes,
    riskLevel,
  };
}
