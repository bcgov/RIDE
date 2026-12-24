from django.db import migrations


class Migration(migrations.Migration):

    dependencies = [
        ('events', '0027_event_note_id_version_index'),
        ('events', '0029_delete_open511syncqueue'),
    ]

    operations = [
        # 0025_open511_indexes used to add this index on (id, version).
        # 0027_event_note_id_version_index adds the same one, so drop the old
        # copy from any database that ran 0025 before it changed
        migrations.RunSQL(
            'DROP INDEX IF EXISTS event_id_version_idx',
            migrations.RunSQL.noop,
        ),
    ]
