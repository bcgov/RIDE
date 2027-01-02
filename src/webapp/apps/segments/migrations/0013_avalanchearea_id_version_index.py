from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('segments', '0012_avalanchearea'),
    ]

    operations = [
        migrations.AddIndex(
            model_name='avalanchearea',
            index=models.Index(fields=['id', 'version'], name='segments_avalanche_id_version'),
        ),
    ]
