#!/bin/sh
# Approval gateway, observe mode.
#
# Forwards the Claude Code hook event on stdin to the local gateway so it can
# be logged, and throws the response away. This script prints nothing and
# always exits 0, which Claude Code reads as "no decision": it cannot allow,
# deny or change any tool call, whatever the gateway answers. If the gateway
# is not running, the event is simply not recorded.
curl -s -m 2 -X POST -H 'content-type: application/json' --data-binary @- \
    "${APPROVAL_GATEWAY_URL:-http://127.0.0.1:3210}/api/v1/hooks/claude-code" >/dev/null 2>&1
exit 0
