This is DriveBC's implementation of the Open511 specification: road events in
British Columbia, such as incidents, construction and road conditions. It
describes the resources, filters and fields the API supports.

There are five resources. Only **events** changes from minute to minute, and
its filters select which events are returned. The other four return static
content. The API is public and read only, and in English only.

Use of the information provided by this API is governed by the
[Open Government Licence – British Columbia]($licence_url). See also the
[API Terms of Use]($terms_url).

### Formats

Every resource is available as JSON (the default) and XML, and events also as
KML. Add `format=json`, `format=xml` or `format=kml` to the query string, or
send an `Accept: application/xml` header for XML. `format` wins over `Accept`.
KML is only available with `format=kml`.

Fields that aren't part of the Open511 specification start with `+` in JSON,
such as `+ivr_message`. In XML most of them are in a DriveBC extensions
namespace instead. Links are `url` fields in JSON and `<link>` elements in XML.

Coordinates are WGS84 (EPSG:4326): longitude then latitude in JSON and KML, and
latitude then longitude in XML.

### Paging

By default $default_limit events are returned. Use `limit` to ask for up to
$max_limit, and `offset` to skip events. To get 300 events in 3 calls:

- [$api/events?limit=100&offset=0]($api/events?limit=100&offset=0)
- [$api/events?limit=100&offset=100]($api/events?limit=100&offset=100)
- [$api/events?limit=100&offset=200]($api/events?limit=100&offset=200)

`pagination` in the response links to the next and previous pages. There is no
`next_url` on the last page.

### Filtering events

Filters can be combined in one request, and an event must match all of them.
A filter that matches nothing returns an empty list.

| Filter | Example |
| --- | --- |
| `status` | All events that are active, which is the default: [status=ACTIVE]($api/events?status=ACTIVE) |
| `severity` | Events with a severity of MAJOR: [severity=MAJOR]($api/events?severity=MAJOR) |
| `jurisdiction` | Events in the jurisdiction `drivebc.ca`. It is the only one, so this returns all active events: [jurisdiction=drivebc.ca]($api/events?jurisdiction=drivebc.ca) |
| `event_type` | Incidents: [event_type=INCIDENT]($api/events?event_type=INCIDENT) |
| `event_subtype` | Road maintenance: [event_subtype=ROAD_MAINTENANCE]($api/events?event_subtype=ROAD_MAINTENANCE) |
| `created` | Events created after a date and time: [created=>2026-01-01T12:00:00Z]($api/events?created=%3E2026-01-01T12:00:00Z) |
| `updated` | Events last updated before a date and time: [updated=<2027-01-01T12:00:00Z]($api/events?updated=%3C2027-01-01T12:00:00Z) |
| `road_name` | Events on Highway 1: [road_name=Highway 1]($api/events?road_name=Highway%201) |
| `area_id` | Events in the Rocky Mountain District: [area_id=drivebc.ca/3]($api/events?area_id=drivebc.ca/3) |
| `bbox` | Events in a bounding box around Greater Vancouver: [bbox=-123.45,48.99,-122.45,49.49]($api/events?bbox=-123.45,48.99,-122.45,49.49) |
| `geography` and `tolerance` | Events within 10 km of the Lions Gate Bridge in Vancouver. The two must be used together: [geography=POINT(49.315059 -123.138925)&tolerance=10000]($api/events?geography=POINT%2849.315059%20-123.138925%29&tolerance=10000) |
| `in_effect_on` | Active events in effect at any time in July 2026. Add `status=ALL` to include those that are over: [in_effect_on=2026-07-01T00:00,2026-07-31T23:59]($api/events?in_effect_on=2026-07-01T00:00,2026-07-31T23:59) |

`severity`, `event_type`, `event_subtype`, `area_id` and `road_name` take several
values separated by commas and match any of them, for example
[area_id=drivebc.ca/10,drivebc.ca/11]($api/events?area_id=drivebc.ca/10,drivebc.ca/11).

### Dates and times

Dates in filters are in ISO 8601 format. Without a time zone they are read as
Pacific time (America/Vancouver). `created` and `updated` in responses are in
Pacific time with their offset. The intervals in `schedule` are in UTC, to the
minute and without an offset.

### Errors

Errors have an `error` message and an `error_code`:

| Code | Meaning | HTTP status |
| --- | --- | --- |
$error_rows

### Caching

Responses say how long they may be kept in `Cache-Control`: $event_max_age
seconds for events and errors, and $document_max_age seconds for the other
resources. Requesting events more often than that may return the same data.
