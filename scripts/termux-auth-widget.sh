#!/data/data/com.termux/files/usr/bin/bash







SERVER="${OPENCLAW_SERVER:-openclaw-host}"


termux-toast "Checking OpenClaw auth..."

STATUS=$(ssh "$SERVER" '$HOME/openclaw/scripts/claude-auth-status.sh simple' 2>&1)
EXIT_CODE=$?

case "$STATUS" in
    OK)

        DETAILS=$(ssh "$SERVER" '$HOME/openclaw/scripts/claude-auth-status.sh json' 2>&1)
        HOURS=$(echo "$DETAILS" | jq -r '.claude_code.status' | grep -oP '\d+(?=h)' || echo "?")

        termux-vibrate -d 50
        termux-toast "Auth OK (${HOURS}h left)"
        ;;

    CLAUDE_EXPIRING|OPENCLAW_EXPIRING)
        termux-vibrate -d 100


        CHOICE=$(termux-dialog radio -t "Auth Expiring Soon" -v "Re-auth now,Check later,Dismiss")
        SELECTED=$(echo "$CHOICE" | jq -r '.text // "Dismiss"')

        case "$SELECTED" in
            "Re-auth now")
                termux-toast "Opening auth page..."
                termux-open-url "https://console.anthropic.com/settings/api-keys"


                termux-dialog confirm -t "Re-auth Instructions" -i "1. Create/copy API key from browser
2. Return here and tap OK
3. SSH to server and paste key"


                am start -n com.termux/com.termux.app.TermuxActivity -a android.intent.action.MAIN
                termux-toast "Run: ssh $SERVER '$HOME/openclaw/scripts/mobile-reauth.sh'"
                ;;
            *)
                termux-toast "Reminder: Auth expires soon"
                ;;
        esac
        ;;

    CLAUDE_EXPIRED|OPENCLAW_EXPIRED)
        termux-vibrate -d 300

        CHOICE=$(termux-dialog radio -t "Auth Expired!" -v "Re-auth now,Dismiss")
        SELECTED=$(echo "$CHOICE" | jq -r '.text // "Dismiss"')

        case "$SELECTED" in
            "Re-auth now")
                termux-toast "Opening auth page..."
                termux-open-url "https://console.anthropic.com/settings/api-keys"

                termux-dialog confirm -t "Re-auth Steps" -i "1. Create/copy API key from browser
2. Return here and tap OK to SSH"

                am start -n com.termux/com.termux.app.TermuxActivity -a android.intent.action.MAIN
                termux-toast "Run: ssh $SERVER '$HOME/openclaw/scripts/mobile-reauth.sh'"
                ;;
            *)
                termux-toast "Warning: OpenClaw won't work until re-auth"
                ;;
        esac
        ;;

    *)
        termux-vibrate -d 200
        termux-toast "Error: $STATUS"
        ;;
esac
