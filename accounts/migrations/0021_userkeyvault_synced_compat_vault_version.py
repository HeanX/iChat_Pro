from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ('accounts', '0020_userkeyvault_synced_compat_key_version'),
    ]

    operations = [
        migrations.AddField(
            model_name='userkeyvault',
            name='synced_compat_vault_version',
            field=models.PositiveBigIntegerField(blank=True, null=True),
        ),
    ]
