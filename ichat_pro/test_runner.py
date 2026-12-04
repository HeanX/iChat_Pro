"""Preserve Django TestCase transactions during Channels database calls."""

from unittest.mock import patch

from django.db import connections
from django.test.runner import DiscoverRunner


def close_non_atomic_connections():
    # A Channels call may share TestCase's connection on the same thread.
    # Closing it with autocommit disabled would break the test's outer atomic
    # block. Connections used by workers outside that block still need cleanup.
    for connection in connections.all(initialized_only=True):
        if not connection.in_atomic_block:
            connection.close_if_unusable_or_obsolete()


class IChatTestRunner(DiscoverRunner):
    def setup_test_environment(self, **kwargs):
        super().setup_test_environment(**kwargs)
        self._channels_cleanup = patch('channels.db.close_old_connections', close_non_atomic_connections)
        self._channels_cleanup.start()

    def teardown_test_environment(self, **kwargs):
        self._channels_cleanup.stop()
        super().teardown_test_environment(**kwargs)
