// A file rather than an inline script, which the page's security headers block
globalThis.SwaggerUIBundle({
  url: 'openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  // Don't send the document to swagger.io to be checked
  validatorUrl: null,
});
