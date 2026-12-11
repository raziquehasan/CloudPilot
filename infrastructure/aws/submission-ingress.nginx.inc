# Include at server scope in the production control-plane HTTPS vhost.
set $cloudpilot_submission_closed 1;
if ($request_method ~ ^(GET|HEAD|OPTIONS)$) {
    set $cloudpilot_submission_closed 0;
}
if (-f /var/lib/cloudpilot-submission/ingress.open) {
    set $cloudpilot_submission_closed 0;
}
if ($cloudpilot_submission_closed) {
    return 503 "cloudpilot submission ingress sealed\n";
}
