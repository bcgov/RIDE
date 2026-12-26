from django.db import migrations
from django.core.management import call_command


class Migration(migrations.Migration):
    '''
    Reload the crossroads fixture, which now includes the DIT exit numbers.

    Existing crossroads keep their primary keys, so they're updated in place.
    '''

    def load_fixture(apps, schema_editor):
        # skip load when building test DB
        if schema_editor.connection.settings_dict['NAME'].startswith('test_'):
            return

        call_command('loaddata', 'crossroads.json', app_label='lki')

    def reverse_fixture(apps, schema_editor):
        pass

    dependencies = [
        ('lki', '0012_load_crossroads_fixture'),
    ]

    operations = [
        migrations.RunPython(load_fixture, reverse_fixture)
    ]
