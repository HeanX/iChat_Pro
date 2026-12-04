from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [('accounts', '0018_e2ee_key_management')]

    operations = [
        migrations.AddField(
            model_name='userdevice',
            name='device_name',
            field=models.CharField(blank=True, max_length=100),
        ),
    ]
