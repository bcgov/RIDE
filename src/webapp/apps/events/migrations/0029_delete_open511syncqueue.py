from django.db import migrations


class Migration(migrations.Migration):

    dependencies = [
        ('events', '0028_merge_open511_sync_queue'),
    ]

    operations = [
        migrations.DeleteModel(
            name='Open511SyncQueue',
        ),
    ]
