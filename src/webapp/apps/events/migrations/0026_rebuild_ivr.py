from django.db import migrations
from django.db.models import Q

from apps.events.open511 import build_event_description


def rebuild_ivr(apps, schema_editor):
    '''
    Rebuild the stored IVR text of the versions that are read: the latest of
    each event and the latest approved one. Before 0026, an edit's text ended
    with the previous edit's "Last update" time, a bulk road condition's place
    was cut at a second comma, and one without a comma ran into the conditions.
    '''
    Event = apps.get_model('events', 'Event')

    rebuilt, skipped = 0, []
    events = Event._default_manager.filter(Q(latest=True) | Q(latest_approved=True))
    for event in events.select_related('segment', 'chainup').iterator():
        try:
            ivr = build_event_description(event, ivr=True)
        except Exception as error:
            # Leave text that can't be rebuilt as it is, and say so
            skipped.append(f'{event.id} ({event.pk}): {error!r}')
            continue

        if ivr != event.ivr:
            # update() avoids creating a new version row
            Event._default_manager.filter(pk=event.pk).update(ivr=ivr)
            rebuilt += 1

    if rebuilt:
        print(f'\n  Rebuilt the IVR text of {rebuilt} event versions')
    if skipped:
        print(f'\n  Could not rebuild the IVR text of {len(skipped)} event versions, left as they were:')
        for line in skipped:
            print(f'    {line}')


def noop(apps, schema_editor):
    pass


class Migration(migrations.Migration):

    dependencies = [
        ('events', '0025_open511_indexes'),
    ]

    operations = [
        migrations.RunPython(rebuild_ivr, reverse_code=noop),
    ]
