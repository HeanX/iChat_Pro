from django.conf import settings
from django.db import models


class LoginStepEnrollment(models.Model):
    """Explicit enrollment for the optional email-code second login step.

    An enabled enrollment uses the originally verified address.  Enrollment is granted exclusively through
    the authenticated settings page after the current password plus a code
    emailed to the verified address are both confirmed; the legacy
    ``two_step_verification_enabled`` privacy flag is never proof of
    enrollment.
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='login_step_enrollment',
    )
    enabled = models.BooleanField(default=False)
    verified_email = models.EmailField()
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        state = 'enabled' if self.enabled else 'disabled'
        return f'LoginStepEnrollment for {self.user.username} ({state})'
