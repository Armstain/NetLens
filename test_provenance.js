const assert = require('assert');
const {
  normalizeText,
  extractNumeric,
  indexResponseBody,
  parseRscPayload,
  findDataSources,
} = require('./provenance.js');

// 1. Numeric normalization tests
assert.strictEqual(extractNumeric('৳89,999'), 89999);
assert.strictEqual(extractNumeric('$1,299.00'), 1299);
assert.strictEqual(extractNumeric('12.5%'), 12.5);
assert.strictEqual(extractNumeric('89999'), 89999);
assert.strictEqual(extractNumeric(89999), 89999);
assert.strictEqual(extractNumeric('not a number'), null);

// 2. Exact value match & JSON path
const req1 = {
  id: 1,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/products/123',
  status: 200,
  contentType: 'application/json',
  startedAt: 1000,
  responseBody: JSON.stringify({
    data: {
      product: {
        id: 123,
        name: 'iPhone 15',
        price: 89999,
        inStock: true,
        image: 'https://cdn.example.com/p123.jpg',
      },
    },
  }),
};

const resExact = findDataSources(
  { text: 'iPhone 15', tag: 'h1', classes: ['title'] },
  [req1]
);
assert.strictEqual(resExact.candidates.length, 1);
assert.strictEqual(resExact.candidates[0].confidence, 'High');
assert.strictEqual(resExact.candidates[0].jsonPath, 'data.product.name');
assert.strictEqual(resExact.candidates[0].matchReason, 'exact-value');

// 3. Formatted numeric match (৳89,999 -> 89999)
const resNumeric = findDataSources(
  { text: '৳89,999', tag: 'span', classes: ['price'], nearbyText: 'Price: ' },
  [req1]
);
assert.strictEqual(resNumeric.candidates.length, 1);
assert.strictEqual(resNumeric.candidates[0].confidence, 'Medium');
assert.strictEqual(resNumeric.candidates[0].jsonPath, 'data.product.price');
assert.strictEqual(resNumeric.candidates[0].apiValue, 89999);
assert.strictEqual(resNumeric.candidates[0].matchReason, 'numeric-match');

// Formatted numeric match WITH sibling corroboration (in card with 'iPhone 15') -> High
const resNumericCorroborated = findDataSources(
  {
    text: '৳89,999',
    tag: 'span',
    classes: ['price'],
    nearbyText: 'Price: ',
    containerTexts: ['iPhone 15', '৳89,999'],
  },
  [req1]
);
assert.strictEqual(resNumericCorroborated.candidates[0].confidence, 'High');

// Generic non-distinct number (e.g. 63 or 10) -> Low
const reqGeneric = {
  id: 10,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/stats',
  status: 200,
  contentType: 'application/json',
  startedAt: 1150,
  responseBody: JSON.stringify({
    count: 63,
    limit: 63,
    page: 1,
    total: 200,
  }),
};
const resGeneric = findDataSources(
  { text: '63', tag: 'span' },
  [reqGeneric]
);
assert.strictEqual(resGeneric.candidates[0].confidence, 'Low');

// 4. Attribute match (image src)
const resAttr = findDataSources(
  { text: '', tag: 'img', attributes: { src: 'https://cdn.example.com/p123.jpg' } },
  [req1]
);
assert.strictEqual(resAttr.candidates.length, 1);
assert.strictEqual(resAttr.candidates[0].confidence, 'High');
assert.strictEqual(resAttr.candidates[0].jsonPath, 'data.product.image');
assert.strictEqual(resAttr.candidates[0].matchReason, 'attribute-match');

// 5. Combined fields (firstName + lastName -> 'John Doe')
const req2 = {
  id: 2,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/user/profile',
  status: 200,
  contentType: 'application/json',
  startedAt: 1100,
  responseBody: JSON.stringify({
    user: {
      firstName: 'John',
      lastName: 'Doe',
      email: 'john@example.com',
    },
  }),
};

const resCombined = findDataSources(
  { text: 'John Doe', tag: 'span', classes: ['author-name'] },
  [req2]
);
assert.strictEqual(resCombined.candidates.length, 1);
assert.strictEqual(resCombined.candidates[0].confidence, 'High');
assert.strictEqual(resCombined.candidates[0].matchReason, 'combined-fields');
assert.strictEqual(resCombined.candidates[0].apiValue, 'John Doe');

// 6. Duplicate values across multiple responses: disambiguated by container context
const reqCatalogA = {
  id: 3,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/catalog/phones',
  status: 200,
  contentType: 'application/json',
  startedAt: 1200,
  responseBody: JSON.stringify({
    items: [
      { id: 101, name: 'Budget Phone', price: 150 },
      { id: 102, name: 'Pro Phone', price: 999 },
    ],
  }),
};

const reqCatalogB = {
  id: 4,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/catalog/accessories',
  status: 200,
  contentType: 'application/json',
  startedAt: 1300,
  responseBody: JSON.stringify({
    items: [
      { id: 201, name: 'Case', price: 150 }, // same price: 150!
    ],
  }),
};

// User clicked '150' inside a card that also contains 'Budget Phone'
const resDuplicate = findDataSources(
  {
    text: '$150',
    tag: 'span',
    classes: ['price'],
    nearbyText: 'Price: ',
    containerTexts: ['Budget Phone', '$150', 'Add to Cart'],
  },
  [reqCatalogA, reqCatalogB]
);

assert.ok(resDuplicate.candidates.length >= 2);
// reqCatalogA should rank higher than reqCatalogB because 'Budget Phone' corroborates it
assert.strictEqual(resDuplicate.candidates[0].requestId, 3);
assert.strictEqual(resDuplicate.candidates[0].jsonPath, 'items[0].price');
assert.strictEqual(resDuplicate.candidates[0].confidence, 'High');
assert.ok(resDuplicate.candidates[0].confidenceScore > resDuplicate.candidates[1].confidenceScore);

// 7. WebSocket frame payload matching
const wsReq = {
  id: 5,
  kind: 'wsframe',
  wsId: 'ws1',
  dir: 'recv',
  url: 'wss://live.example.com/feed',
  startedAt: 1400,
  data: JSON.stringify({ ticker: 'BTC', price: 65432.1 }),
};

const resWs = findDataSources(
  { text: '65,432.10', tag: 'td', classes: ['crypto-price'] },
  [wsReq]
);
assert.strictEqual(resWs.candidates.length, 1);
assert.strictEqual(resWs.candidates[0].sourceType, 'websocket');
assert.strictEqual(resWs.candidates[0].jsonPath, 'price');

// 8. No matching source & SSR detection fallback
const resNoMatch = findDataSources(
  { text: 'Static Footer Copyright 2026', inInitialHtml: false },
  [req1, req2]
);
assert.strictEqual(resNoMatch.candidates.length, 0);
assert.ok(resNoMatch.fallback.includes('No matching network source found'));

const resSsr = findDataSources(
  { text: 'Server Rendered Title', inInitialHtml: true },
  [req1, req2]
);
assert.strictEqual(resSsr.candidates.length, 0);
assert.ok(resSsr.fallback.includes('Server-rendered / initial document'));

// 9. Edge Case: Transformed data mismatch (API: 100, UI: ৳12,340 - must NOT match)
const reqTransformed = {
  id: 6,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/item',
  status: 200,
  contentType: 'application/json',
  startedAt: 1500,
  responseBody: JSON.stringify({ price: 100 }),
};
const resTransformed = findDataSources(
  { text: '৳12,340', tag: 'span', classes: ['price'] },
  [reqTransformed]
);
assert.strictEqual(resTransformed.candidates.length, 0);

// 10. Edge Case: European numeric formatting (1.299,50 € -> 1299.5, 12,50 € -> 12.5)
assert.strictEqual(extractNumeric('1.299,50 €'), 1299.5);
assert.strictEqual(extractNumeric('12,50 €'), 12.5);
const reqEuro = {
  id: 7,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/euro-item',
  status: 200,
  contentType: 'application/json',
  startedAt: 1600,
  responseBody: JSON.stringify({ price: 1299.5 }),
};
const resEuro = findDataSources(
  { text: '1.299,50 €', tag: 'span', nearbyText: 'Price: ' },
  [reqEuro]
);
assert.strictEqual(resEuro.candidates.length, 1);
assert.strictEqual(resEuro.candidates[0].apiValue, 1299.5);

// 11. Edge Case: Boolean formatting (inStock: true -> 'Available' / 'In stock')
const resBool = findDataSources(
  { text: 'Available', tag: 'span', classes: ['status-badge'] },
  [req1]
);
assert.strictEqual(resBool.candidates.length, 1);
assert.strictEqual(resBool.candidates[0].jsonPath, 'data.product.inStock');
assert.strictEqual(resBool.candidates[0].apiValue, true);

// 12. Edge Case: Date formatting (2026-09-21T10:00:00Z -> 'Sep 21, 2026' or '2026-09-21')
const reqDate = {
  id: 8,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/event',
  status: 200,
  contentType: 'application/json',
  startedAt: 1700,
  responseBody: JSON.stringify({ eventDate: '2026-09-21T10:00:00Z' }),
};
const resDate = findDataSources(
  { text: '2026-09-21', tag: 'span' },
  [reqDate]
);
assert.strictEqual(resDate.candidates.length, 1);
assert.strictEqual(resDate.candidates[0].jsonPath, 'eventDate');

// 13. Deep & Large Search API response (facets + 100s of primitives before hotels)
const reqHotelSearch = {
  id: 20,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/hotels/search',
  status: 200,
  contentType: 'application/json',
  startedAt: 2000,
  responseBody: JSON.stringify({
    session: { id: 'sess-abc-123', city: 'Dubai' },
    filters: {
      amenities: Array.from({ length: 80 }, (_, i) => ({ id: i, name: 'Amenity ' + i, count: i * 2 })),
      neighborhoods: Array.from({ length: 40 }, (_, i) => ({ id: i, name: 'District ' + i })),
    },
    data: {
      results: [
        {
          id: 101,
          name: 'Marina Walk Gem Modern Apartments',
          rates: [{ total: 36338.17 }]
        },
        {
          id: 102,
          name: 'Dubai Marine Beach Resort & Spa',
          rates: [{
            customerPrice: 23890.03,
            purchasePrice: 22087.03,
            supplierPrice: 180.09
          }]
        },
        {
          id: 103,
          name: 'Dubai Marriott Harbour Hotel & Suites',
          rates: [{ total: 10377.68 }]
        }
      ]
    }
  }),
};

// 14. Title substring & prefix matching ('Marine Beach Resort & Spa' ↔ 'Dubai Marine Beach Resort & Spa')
const resTitleSub = findDataSources(
  { text: 'Marine Beach Resort & Spa', tag: 'h3', classes: ['hotel-title'] },
  [reqHotelSearch]
);
assert.strictEqual(resTitleSub.candidates.length, 1);
assert.strictEqual(resTitleSub.candidates[0].jsonPath, 'data.results[1].name');
assert.strictEqual(resTitleSub.candidates[0].apiValue, 'Dubai Marine Beach Resort & Spa');

// Truncated title with ellipsis ('Marriott Harbour Hotel...' ↔ 'Dubai Marriott Harbour Hotel & Suites')
const resTitleTrunc = findDataSources(
  { text: 'Marriott Harbour Hotel...', tag: 'h3' },
  [reqHotelSearch]
);
assert.strictEqual(resTitleTrunc.candidates.length, 1);
assert.strictEqual(resTitleTrunc.candidates[0].jsonPath, 'data.results[2].name');

// 15. Price match with currency and deep path
const resHotelPrice = findDataSources(
  {
    text: '৳ 23,890.03',
    tag: 'h4',
    classes: ['font-tgmono', 'font-bold'],
    containerTexts: ['Marine Beach Resort & Spa', 'Standard Double or Twin Room', '৳ 23,890.03'],
  },
  [reqHotelSearch]
);
assert.strictEqual(resHotelPrice.candidates.length, 1);
assert.strictEqual(resHotelPrice.candidates[0].jsonPath, 'data.results[1].rates[0].customerPrice');
assert.strictEqual(resHotelPrice.candidates[0].apiValue, 23890.03);

// 16. Container entity fallback: client-side marked up price (UI: ৳ 23,890.03, API only has purchasePrice: 22087.03)
const reqMarkupOnly = {
  id: 21,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/hotels/b2b-search',
  status: 200,
  contentType: 'application/json',
  startedAt: 2100,
  responseBody: JSON.stringify({
    data: {
      results: [
        {
          id: 202,
          name: 'Dubai Marine Beach Resort & Spa',
          rates: [{
            purchasePrice: 22087.03,
            supplierPrice: 180.09
          }]
        }
      ]
    }
  }),
};

const resMarkup = findDataSources(
  {
    text: '৳ 23,890.03',
    tag: 'h4',
    classes: ['font-tgmono', 'font-bold'],
    containerTexts: ['Marine Beach Resort & Spa', 'Standard Double or Twin Room', '৳ 23,890.03'],
  },
  [reqMarkupOnly]
);
assert.strictEqual(resMarkup.candidates.length, 1);
assert.strictEqual(resMarkup.candidates[0].matchReason, 'container-entity');
assert.strictEqual(resMarkup.candidates[0].jsonPath, 'data.results[0].rates[0].purchasePrice');
assert.strictEqual(resMarkup.candidates[0].apiValue, 22087.03);

// 17. Composite Container / Card Inspection (Card fed by multiple APIs)
const reqAds = {
  id: 22,
  kind: 'fetch',
  method: 'POST',
  url: 'https://api.example.com/marketing/advertisement-list',
  status: 200,
  contentType: 'application/json',
  startedAt: 1900,
  responseBody: JSON.stringify({
    advertisements: [
      { id: 'ad-1', supplierName: 'Expedia - Sandbox', tag: 'Connected Suppliers' }
    ]
  })
};

const compositeCardContext = {
  isContainer: true,
  tag: 'div',
  classes: ['hotel-card'],
  text: 'Marine Beach Resort & Spa Connected Suppliers Expedia - Sandbox ৳ 23,890.03',
  subElements: [
    { text: 'Marine Beach Resort & Spa', tag: 'h3' },
    { text: '৳ 23,890.03', tag: 'h4' },
    { text: 'Expedia - Sandbox', tag: 'span' },
  ],
};

const resComposite = findDataSources(compositeCardContext, [reqHotelSearch, reqAds]);
assert.strictEqual(resComposite.isContainer, true);
assert.strictEqual(resComposite.contributingRequests.length, 2);
// reqHotelSearch should contribute 2 fields
const hotelContrib = resComposite.contributingRequests.find(r => r.requestId === 20);
assert.ok(hotelContrib);
assert.strictEqual(hotelContrib.matchCount, 2);
assert.strictEqual(hotelContrib.confidence, 'High');
// reqAds should contribute 1 field
const adsContrib = resComposite.contributingRequests.find(r => r.requestId === 22);
assert.ok(adsContrib);
assert.strictEqual(adsContrib.matchCount, 1);

// 18. SSR Hydration: Next.js __NEXT_DATA__
const nextDataPayload = {
  id: '__NEXT_DATA__',
  name: 'Next.js (__NEXT_DATA__)',
  json: JSON.stringify({
    props: {
      pageProps: {
        product: {
          id: 'mbp-16',
          title: 'MacBook Pro 16',
          price: 2499,
          currency: 'USD'
        }
      }
    }
  })
};

const resNextData = findDataSources(
  {
    text: 'MacBook Pro 16',
    inInitialHtml: true,
    ssrPayloads: [nextDataPayload]
  },
  [] // No client network requests
);
assert.strictEqual(resNextData.candidates.length, 1);
assert.strictEqual(resNextData.candidates[0].sourceType, 'ssr');
assert.strictEqual(resNextData.candidates[0].jsonPath, 'props.pageProps.product.title');
assert.strictEqual(resNextData.candidates[0].apiValue, 'MacBook Pro 16');
assert.strictEqual(resNextData.candidates[0].confidence, 'High');

// 19. SSR Hydration: Schema.org JSON-LD Structured Data
const jsonLdPayload = {
  id: 'ld-json-0',
  name: 'JSON-LD (@type: Product)',
  json: JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'Wireless Noise Canceling Headphones',
    offers: {
      '@type': 'Offer',
      price: 299,
      priceCurrency: 'USD'
    }
  })
};

const resJsonLd = findDataSources(
  {
    text: '$299',
    inInitialHtml: true,
    ssrPayloads: [jsonLdPayload]
  },
  []
);
assert.strictEqual(resJsonLd.candidates.length, 1);
assert.strictEqual(resJsonLd.candidates[0].sourceType, 'ssr');
assert.strictEqual(resJsonLd.candidates[0].jsonPath, 'offers.price');
assert.strictEqual(resJsonLd.candidates[0].apiValue, 299);

// 20. SSR Composite Card / Container
const ssrCardContext = {
  isContainer: true,
  tag: 'div',
  classes: ['product-card'],
  text: 'MacBook Pro 16 $2,499',
  inInitialHtml: true,
  subElements: [
    { text: 'MacBook Pro 16', tag: 'h2' },
    { text: '$2,499', tag: 'span' },
  ],
  ssrPayloads: [nextDataPayload]
};

const resSsrCard = findDataSources(ssrCardContext, []);
assert.strictEqual(resSsrCard.isContainer, true);
assert.strictEqual(resSsrCard.contributingRequests.length, 1);
assert.strictEqual(resSsrCard.contributingRequests[0].sourceType, 'ssr');
assert.strictEqual(resSsrCard.contributingRequests[0].matchCount, 2);
assert.strictEqual(resSsrCard.totalFieldsMatched, 2);

// 21. Precedence: Live network request over SSR hydration
const liveProductReq = {
  id: 30,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/products/mbp-16',
  status: 200,
  contentType: 'application/json',
  startedAt: 5000,
  responseBody: JSON.stringify({ title: 'MacBook Pro 16' })
};

const resPrecedence = findDataSources(
  {
    text: 'MacBook Pro 16',
    inInitialHtml: true,
    ssrPayloads: [nextDataPayload]
  },
  [liveProductReq]
);
assert.ok(resPrecedence.candidates.length >= 2);
// Top match should be the live network request due to startedAt > 0
assert.strictEqual(resPrecedence.candidates[0].sourceType, 'network');
assert.strictEqual(resPrecedence.candidates[0].requestId, 30);
// Second match is the SSR payload
assert.strictEqual(resPrecedence.candidates[1].sourceType, 'ssr');

// 22. SSR Fallback when field is not found in hydration state
const resSsrNotFound = findDataSources(
  {
    text: 'Custom Hardcoded Slogan',
    inInitialHtml: true,
    ssrPayloads: [nextDataPayload]
  },
  []
);
assert.strictEqual(resSsrNotFound.candidates.length, 0);
assert.ok(resSsrNotFound.fallback.includes('No matching field found in embedded hydration state'));

// 23. Empty text + empty/tiny attributes must not match arbitrary strings
const devOverlayReq = {
  id: 40,
  kind: 'fetch',
  method: 'POST',
  url: 'http://localhost:3000/__nextjs_original-stack-frames',
  status: 200,
  contentType: 'application/json',
  startedAt: 6000,
  responseBody: JSON.stringify({ originalStackFrame: { methodName: 'flushSync$1', file: '' } }),
};
const resEmpty = findDataSources(
  { text: '', attributes: { 'data-state': '', 'data-i': '1' } },
  [devOverlayReq]
);
assert.strictEqual(resEmpty.candidates.length, 0);

// 24. A real attribute still matches, and the card shows which attribute
const resAttrLabel = findDataSources(
  { text: '', attributes: { src: 'https://cdn.example.com/img/mbp-16.png' } },
  [{ id: 41, kind: 'fetch', method: 'GET', url: 'https://api.example.com/p', status: 200, contentType: 'application/json', startedAt: 6100, responseBody: JSON.stringify({ image: 'https://cdn.example.com/img/mbp-16.png' }) }]
);
assert.strictEqual(resAttrLabel.candidates.length, 1);
assert.strictEqual(resAttrLabel.candidates[0].matchReason, 'attribute-match');
assert.strictEqual(resAttrLabel.candidates[0].displayedValue, '[src] https://cdn.example.com/img/mbp-16.png');

// 25. Container-entity must not anchor on a repeated category value or fire for text
const reqHotelList = {
  id: 50,
  kind: 'fetch',
  method: 'POST',
  url: 'https://api.example.com/hotels/search',
  status: 200,
  contentType: 'application/json',
  startedAt: 7000,
  responseBody: JSON.stringify({
    results: [
      { name: 'Hotel Bergara', address: 'Carrer De Bergara, 11', rate_type: 'Room-Only', total_amount: 34779.39, sell_price: 38257.33 },
      { name: 'Mambo Tango', address: 'Poeta Cabanyes, 23', rate_type: 'Room-Only', total_amount: 22850.12, sell_price: 25134.00 },
    ],
  }),
};
const hotelCard = ['MAMBO TANGO', 'Double Room No Window', 'Room-Only'];

// Text with no direct match: no guessed numeric field
const resNameGuess = findDataSources({ text: 'Free WiFi Included', containerTexts: hotelCard }, [reqHotelList]);
assert.strictEqual(resNameGuess.candidates.length, 0);

// Marked-up price: anchors on the unique name, not "Room-Only", and picks the closest price field
const resMarkedUpPrice = findDataSources(
  { text: '৳ 25,500.00', containerTexts: ['Room-Only', ...hotelCard] },
  [reqHotelList]
);
assert.strictEqual(resMarkedUpPrice.candidates.length, 1);
assert.strictEqual(resMarkedUpPrice.candidates[0].matchReason, 'container-entity');
assert.strictEqual(resMarkedUpPrice.candidates[0].jsonPath, 'results[1].sell_price');

// 26. Next.js RSC flight payload: parsed into rows, field paths and numbers work
const rscBody = [
  '0:{"a":"$@1","f":"","b":"0DDw2QF"}',
  '1:{"status":"success","total_hotel":2,"data":[{"hotel_name":"Shama Petchburi 47 Bangkok","address":"36 Soi soonvijai, New Petchburi Rd 47","sell_price":597.47},{"hotel_name":"Holiday Inn Express Bangkok","sell_price":557.98}]}',
  '2:I[7123,["static/chunks/app.js"],"HotelCard"]',
  '3:["$","button",null,{"className":"btn","children":"View Details Now"}]',
].join('\n');
const parsedRsc = parseRscPayload(rscBody);
assert.ok(parsedRsc);
assert.strictEqual(parsedRsc['1'].data[0].hotel_name, 'Shama Petchburi 47 Bangkok');
assert.strictEqual(parseRscPayload('{"plain":"json"}'), null);
assert.strictEqual(parseRscPayload('12:30 PM meeting'), null);

const reqRsc = {
  id: 60,
  kind: 'fetch',
  method: 'GET',
  url: 'https://flyhavenza.com/hotel/search?guest_nationality=BD&_rsc=52Qv5FjCe3RfogR4',
  status: 200,
  contentType: 'text/x-component',
  startedAt: 8000,
  responseBody: rscBody,
};
assert.strictEqual(indexResponseBody(reqRsc).isRsc, true);

const resRscName = findDataSources({ text: 'Shama Petchburi 47 Bangkok' }, [reqRsc]);
assert.strictEqual(resRscName.candidates[0].jsonPath, '1.data[0].hotel_name');
assert.strictEqual(resRscName.candidates[0].confidence, 'High');

const resRscPrice = findDataSources({ text: '৳597.47' }, [reqRsc]);
assert.strictEqual(resRscPrice.candidates[0].jsonPath, '1.data[0].sell_price');

// Hardcoded JSX text in the server component tree is flagged low, not data
const resRscLabel = findDataSources({ text: 'View Details Now' }, [reqRsc]);
assert.strictEqual(resRscLabel.candidates[0].confidence, 'Low');
assert.ok(resRscLabel.candidates[0].matchDetails.includes('server-component markup'));

// Reveal phase 1: formatted dates reach the date check, short text doesn't match dates
const resDateFormatted = findDataSources({ text: 'Sep 21, 2026', tag: 'span' }, [reqDate]);
assert.strictEqual(resDateFormatted.candidates.length, 1);
assert.strictEqual(resDateFormatted.candidates[0].jsonPath, 'eventDate');

for (const text of ['21', 'Sep', '2026']) {
  const res = findDataSources({ text, tag: 'span' }, [reqDate]);
  assert.strictEqual(res.candidates.length, 0, `"${text}" must not match a date field`);
}

// Short values with nothing to corroborate them are Low, wherever they match
const reqShort = {
  id: 90,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/settings',
  status: 200,
  contentType: 'application/json',
  startedAt: 3000,
  responseBody: JSON.stringify({ page: 1, enabled: false, code: 'OK' }),
};
for (const text of ['1', 'No', 'OK']) {
  const res = findDataSources({ text, tag: 'span' }, [reqShort]);
  assert.ok(res.candidates.length >= 1, `"${text}" still lists its match`);
  assert.strictEqual(res.candidates[0].confidence, 'Low', `"${text}" must be Low without corroboration`);
}

// Attribute matches need a whole path segment, not any shared suffix
const reqCard = {
  id: 91,
  kind: 'fetch',
  method: 'GET',
  url: 'https://api.example.com/ui',
  status: 200,
  contentType: 'application/json',
  startedAt: 3100,
  responseBody: JSON.stringify({ variant: 'card', image: '/img/hotel-42.jpg' }),
};
const resTestId = findDataSources({ text: '', tag: 'div', attributes: { 'data-testid': 'hotel-card' } }, [reqCard]);
assert.ok(!resTestId.candidates.some(c => c.matchReason === 'attribute-match'));
const resSrc = findDataSources({ text: '', tag: 'img', attributes: { src: 'https://cdn.example.com/img/hotel-42.jpg' } }, [reqCard]);
assert.strictEqual(resSrc.candidates[0].matchReason, 'attribute-match');
assert.strictEqual(resSrc.candidates[0].jsonPath, 'image');
assert.strictEqual(resSrc.candidates[0].confidence, 'High');

// A container's confidence comes from its best field, not from how many weak ones it has
const resWeakContainer = findDataSources({
  isContainer: true,
  tag: 'div',
  text: '1 No',
  subElements: [{ text: '1', tag: 'span' }, { text: 'No', tag: 'span' }],
}, [reqShort]);
assert.ok(resWeakContainer.contributingRequests.length >= 1);
assert.strictEqual(resWeakContainer.contributingRequests[0].confidence, 'Low');

console.log('All provenance tests passed!');


