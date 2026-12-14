"""
ASGI config for ichat_pro project.

It exposes the ASGI callable as a module-level variable named ``application``.

For more information on this file, see
https://docs.djangoproject.com/en/6.0/howto/deployment/asgi/
"""

import os

from channels.auth import AuthMiddleware
from channels.sessions import CookieMiddleware, SessionMiddleware
from channels.routing import ProtocolTypeRouter, URLRouter
from channels.security.websocket import AllowedHostsOriginValidator
from django.core.asgi import get_asgi_application

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'ichat_pro.settings')

django_asgi_app = get_asgi_application()

from accounts.e2ee_access import EntryCookieMiddleware
from chat.routing import websocket_urlpatterns

application = ProtocolTypeRouter({
    'http': django_asgi_app,
    'websocket': AllowedHostsOriginValidator(
        CookieMiddleware(EntryCookieMiddleware(
            SessionMiddleware(AuthMiddleware(URLRouter(websocket_urlpatterns)))
        ))
    ),
})
