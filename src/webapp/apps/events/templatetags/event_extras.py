# DBC22-7322: ported from DBC apps/event/templatetags/event_extras.py
# (DBC22-6954 @ dd9770a3).

import re
from collections import Counter

from django import template

from apps.events.enums import (
    EVENT_DIRECTION_DISPLAY,
    EventDisplayCategory,
    EventSeverity,
    EventType,
)
from apps.events.helpers import (
    get_condition_items,
    get_in_effect_items,
    get_location_length,
    get_restriction_items,
    get_traffic_impact_items,
)

register = template.Library()


@register.filter
def event_image_id(event):
    from apps.events.tasks import get_image_type_file_name

    file_name = get_image_type_file_name(event)
    return file_name.split('.')[0]


@register.filter
def situation_label(event):
    ''' The situation, or the first condition of a road condition, as in RIDE's preview '''
    if event.event_type == EventType.ROAD_CONDITION:
        return next(iter(get_condition_items(event)), '')

    return event.situation_name


@register.filter
def no_autolink(value):
    # zwnj stops mail clients linking names like "Highway 20" to maps
    # nbsp keeps "Highway 5" on one line
    return re.sub(r'(?<=Highway) (?=\d)', ' ‌', str(value)).replace(' ', ' ‌')


@register.filter
def event_label(event):
    from apps.events.tasks import get_event_subject_label

    return get_event_subject_label(event)


@register.filter
def event_theme(event):
    closure = event.display_category == EventDisplayCategory.CLOSURE or event.closed
    if closure or event.severity == EventSeverity.MAJOR:
        return {'bg': '#F4E1E2', 'color': '#B73433'}

    if event.display_category == EventDisplayCategory.CHAIN_UP:
        return {'bg': '#FDF9D5', 'color': '#2D2D2D'}

    return {'bg': '#FEF0D8', 'color': '#584215'}


@register.filter
def has_changed(event, field):
    return field in getattr(event, 'changed', [])


ITEM_GETTERS = {
    'impacts': get_traffic_impact_items,
    'conditions': get_condition_items,
    'in_effect': get_in_effect_items,
    'restrictions': get_restriction_items,
}


def mark_changes(current, previous):
    ''' What is there now, 'added' unless it was before, then what is gone as 'removed' '''

    return [(text, '' if text in previous else 'added') for text in current] + \
        [(text, 'removed') for text in previous if text not in current]


@register.filter
def item_changes(event, field):
    # Kept on the event: the legend check and the card both ask for these
    cache = event.__dict__.setdefault('_item_changes', {})
    if field not in cache:
        current = ITEM_GETTERS[field](event)
        previous = ITEM_GETTERS[field](event.previous) if getattr(event, 'previous', None) else current
        cache[field] = mark_changes(current, previous)
    return cache[field]


@register.filter
def event_title(event):
    route, _, alias = (event.route_at or '').partition(', ')
    name = event.highway_segment_names or route
    direction = EVENT_DIRECTION_DISPLAY.get(event.direction) if event.direction != 'NONE' else None
    return {
        'title': f'{direction} on {name}' if direction else name,
        'subtitle': '' if event.highway_segment_names else alias,
    }


@register.filter
def location_blocks(description, landmark=''):
    ''' A block for each reference location, the first one with the landmark under it '''

    lines = [re.sub(r'^(Starts|Ends):', '', line).strip() for line in (description or '').split('<br>')]
    blocks = [[line] for line in lines if line]

    if landmark and not any(landmark in lines for lines in blocks):
        if blocks:
            blocks[0].insert(1, landmark)
        else:
            blocks.append([landmark])

    return blocks


def mark_blocks(blocks, others, status):
    ''' Each block's lines, with the status when the other blocks don't have them (as often) '''

    left = Counter(line for block in others for line in block)
    marked = [[] for _ in blocks]
    for block, lines in zip(marked, blocks):
        for index, line in enumerate(lines):
            block.append({
                'text': line,
                'status': '' if left[line] > 0 else status,
                'is_reference': index == 0,  # not the landmark under it
            })
            left[line] -= 1

    return marked


@register.filter
def location_changes(event):
    ''' The location's blocks with what is new in them marked, then the lines that are gone '''

    current = location_blocks(event.location_description, event.closest_landmark)
    previous = getattr(event, 'previous', None)
    if not previous:
        return mark_blocks(current, current, '')

    before = location_blocks(previous.location_description, previous.closest_landmark)
    gone = [[line for line in block if line['status']] for block in mark_blocks(before, current, 'removed')]
    return mark_blocks(current, before, 'added') + [block for block in gone if block]


def has_location_changes(event):
    extent = location_extent(event)
    if extent:
        return any(status for side in extent['sides'] for _, status in side['lines'])

    return any(line['status'] for block in location_changes(event) for line in block)


def get_location_ends(description):
    ends = {}
    for block in (description or '').split('<br><br>'):
        key, _, rest = block.partition(':')
        lines = [line.strip() for line in rest.split('<br>') if line.strip()]
        if key in ('Starts', 'Ends') and lines:
            ends[key] = lines

    return ends


@register.filter
def location_extent(event):
    ends = get_location_ends(event.location_description)
    if len(ends) < 2:
        return None

    previous = get_location_ends(event.previous.location_description) if getattr(event, 'previous', None) else ends
    return {
        'length': get_location_length(event),
        'sides': [{
            'label': key,
            'lines': mark_changes(ends[key], previous.get(key, [])),
        } for key in ('Starts', 'Ends')],
    }


@register.simple_tag
def item_icon(event, field, text):
    if field == 'restrictions':
        return 'restriction-triangle'

    if field != 'impacts':
        return ''

    if text.startswith('Estimated ') and text.endswith(' delay'):
        return 'impact-clock'

    # Closures, then delays, then the general icon
    impacts = [*(event.impacts or []), *(getattr(getattr(event, 'previous', None), 'impacts', None) or [])]
    is_closed = any(impact.get('closed') and impact.get('label') == text for impact in impacts)
    if is_closed or re.search('clos|block|reduced', text, re.IGNORECASE):
        return 'impact-do-not-enter'

    is_delay = re.search('delay|behind schedule|wait', text, re.IGNORECASE)
    return 'impact-clock' if is_delay else 'impact-exclamation-circle'
