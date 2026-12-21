import re
from urllib.parse import urlsplit

from django import forms
from django.conf import settings
from django.contrib.admin.forms import AdminPasswordChangeForm as StaffPasswordChangeForm
from django.contrib.auth.forms import AdminPasswordChangeForm, PasswordResetForm, SetPasswordForm, UserCreationForm
from django.contrib.auth.models import User

from .models import UserProfile


def normalize_email(email):
    return email.strip().lower()


class EmailAddressForm(forms.Form):
    email = forms.EmailField(max_length=254)

    def clean_email(self):
        return normalize_email(self.cleaned_data['email'])


class EmailCodeForm(forms.Form):
    code = forms.RegexField(
        regex=r'\A[0-9]{6}\Z',
        max_length=6,
        error_messages={
            'required': '请输入邮箱验证码。',
            'invalid': '请输入六位数字验证码。',
        },
    )


class RegistrationForm(UserCreationForm, EmailCodeForm):
    """Custom registration form with enhanced validation."""

    email = forms.EmailField(
        required=True,
        max_length=254,
        error_messages={
            'required': 'Email address is required.',
            'invalid': 'Please enter a valid email address.',
        },
    )

    user_type = forms.ChoiceField(
        choices=UserProfile.UserType.choices,
        initial=UserProfile.UserType.USER,
        required=False,
    )

    class Meta:
        model = User
        fields = ('username', 'email', 'password1', 'password2')

    def clean_username(self):
        username = self.cleaned_data.get('username', '').strip()

        if len(username) < 3:
            raise forms.ValidationError(
                'Username must be at least 3 characters long.',
            )

        if not re.match(r'^[\w.@+-]+$', username):
            raise forms.ValidationError(
                'Username may only contain letters, digits, '
                'and @/./+/-/_ characters.',
            )

        if User.objects.filter(username__iexact=username).exists():
            raise forms.ValidationError(
                'A user with that username already exists.',
            )

        return username

    def clean_email(self):
        email = normalize_email(self.cleaned_data['email'])
        if (
            User.objects.filter(email__iexact=email).exists()
            or UserProfile.objects.filter(verified_email=email).exists()
        ):
            raise forms.ValidationError(
                'A user with that email address already exists.',
            )

        return email

    def clean_password1(self):
        password = self.cleaned_data.get('password1', '')

        if len(password) < 8:
            raise forms.ValidationError(
                'Password must be at least 8 characters long.',
            )

        # Require at least one letter and one digit
        if not re.search(r'[A-Za-z]', password):
            raise forms.ValidationError(
                'Password must contain at least one letter.',
            )

        if not re.search(r'\d', password):
            raise forms.ValidationError(
                'Password must contain at least one digit.',
            )

        # Check against username
        username = self.cleaned_data.get('username', '')
        if username and username.lower() in password.lower():
            raise forms.ValidationError(
                'Password cannot be too similar to your username.',
            )

        return password

    def save(self, commit=True):
        user = super().save(commit=commit)
        user_type = self.cleaned_data.get('user_type') or UserProfile.UserType.USER
        profile, created = UserProfile.objects.get_or_create(user=user)
        profile.user_type = user_type
        profile.save()
        return user


class PasswordOnlySaveMixin:
    """A late password change must not restore stale identity or authorization fields."""

    def save(self, commit=True):
        user = super().save(commit=False)
        if commit:
            user.save(update_fields=['password'])
        return user


class ResetPasswordOnlyForm(PasswordOnlySaveMixin, SetPasswordForm):
    def save(self, commit=True):
        from django.db import transaction
        from .e2ee_vault import revoke_all_user_sessions

        if not commit:
            return super().save(commit=False)
        with transaction.atomic():
            user = super().save(commit=True)
            revoke_all_user_sessions(user.pk)
        return user


class StaffPasswordOnlyForm(PasswordOnlySaveMixin, StaffPasswordChangeForm):
    pass


class ManagedPasswordOnlyForm(PasswordOnlySaveMixin, AdminPasswordChangeForm):
    def save(self, commit=True):
        from django.db import transaction
        from .e2ee_vault import revoke_all_user_sessions

        if not commit:
            return super().save(commit=False)
        with transaction.atomic():
            user = super().save(commit=True)
            revoke_all_user_sessions(user.pk)
        return user


class VerifiedPasswordResetForm(PasswordResetForm):
    def get_users(self, email):
        for user in super().get_users(email):
            profile = getattr(user, 'profile', None)
            if profile and profile.verified_email == normalize_email(email):
                yield user

    def save(self, **kwargs):
        if settings.EMAIL_LINK_ORIGIN:
            origin = urlsplit(settings.EMAIL_LINK_ORIGIN)
            kwargs.update(domain_override=origin.netloc, use_https=origin.scheme == 'https')
        return super().save(**kwargs)


class ProfileForm(forms.ModelForm):
    """Edit nickname, bio, avatar, and username/name fields."""

    first_name = forms.CharField(max_length=150, required=False)
    last_name = forms.CharField(max_length=150, required=False)
    username = forms.CharField(max_length=150, required=True)

    class Meta:
        model = UserProfile
        fields = ('nickname', 'bio', 'avatar', 'phone_number', 'location', 'birthday')

    def __init__(self, *args, **kwargs):
        self._user = kwargs.pop('user', None)
        super().__init__(*args, **kwargs)

    def clean_username(self):
        username = self.cleaned_data.get('username', '').strip()

        if len(username) < 5:
            raise forms.ValidationError(
                'Username must be at least 5 characters long.',
            )

        if not re.match(r'^[a-zA-Z0-9_]+$', username):
            raise forms.ValidationError(
                'Username may only contain letters, digits, and underscores.',
            )

        # Check uniqueness excluding the current user
        qs = User.objects.filter(username__iexact=username)
        if self._user:
            qs = qs.exclude(pk=self._user.pk)
        if qs.exists():
            raise forms.ValidationError(
                'A user with that username already exists.',
            )

        return username
