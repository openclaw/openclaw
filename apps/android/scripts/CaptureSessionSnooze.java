import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;
import org.xml.sax.InputSource;

// The Android screenshot build has a JDK even when it only installs the native JS workspaces.
class CaptureSessionSnooze {
    private static final String PACKAGE = "ai.openclaw.app.debug";
    private static final Pattern COORDINATE = Pattern.compile("[0-9]+");
    private final String adb;
    private final String serial;
    private final Path output;
    private final DocumentBuilder parser;

    CaptureSessionSnooze(String adb, String serial, Path output) throws Exception {
        this.adb = adb;
        this.serial = serial;
        this.output = output;
        var factory = DocumentBuilderFactory.newDefaultNSInstance();
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
        parser = factory.newDocumentBuilder();
    }

    private byte[] run(String... args) throws Exception {
        var command = new ArrayList<>(List.of(adb, "-s", serial));
        command.addAll(List.of(args));
        var process = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.INHERIT).start();
        byte[] bytes = process.getInputStream().readAllBytes();
        if (process.waitFor() != 0) {
            throw new IOException("adb failed: " + String.join(" ", args));
        }
        return bytes;
    }

    private record Tree(String xml, List<Element> nodes) {
        Element find(String label) {
            return nodes.stream().filter(node -> label.equals(node.getAttribute("text"))
                    || label.equals(node.getAttribute("content-desc"))).findFirst().orElse(null);
        }

        boolean hasTextStartingWith(String prefix) {
            return nodes.stream().anyMatch(node -> node.getAttribute("text").startsWith(prefix));
        }
    }

    private Tree tree() throws Exception {
        var bytes = run("exec-out", "uiautomator", "dump", "/dev/tty");
        String raw = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
        Files.writeString(output.resolve("last-ui-dump.txt"), raw);
        int start = raw.indexOf("<?xml");
        int end = raw.lastIndexOf("</hierarchy>");
        // UIAutomator sometimes prints only its startup diagnostic before the root is ready.
        if (start < 0 || end < start) {
            return null;
        }
        String xml = raw.substring(start, end + "</hierarchy>".length());
        NodeList nodes = parser.parse(new InputSource(new StringReader(xml))).getElementsByTagNameNS(null, "node");
        var elements = new ArrayList<Element>(nodes.getLength());
        for (int i = 0; i < nodes.getLength(); i++) {
            elements.add((Element) nodes.item(i));
        }
        return new Tree(xml, elements);
    }

    private Tree waitFor(String label) throws Exception {
        long start = System.nanoTime();
        while (System.nanoTime() - start < TimeUnit.SECONDS.toNanos(45)) {
            Tree tree = tree();
            if (tree != null && tree.find(label) != null) {
                return tree;
            }
            Thread.sleep(500);
        }
        throw new IOException("Timed out waiting for '" + label + "'");
    }

    private void tap(String label, boolean longPress) throws Exception {
        Matcher bounds = COORDINATE.matcher(waitFor(label).find(label).getAttribute("bounds"));
        int[] coords = bounds.results().mapToInt(match -> Integer.parseInt(match.group())).toArray();
        if (coords.length != 4) {
            throw new IOException("Unexpected bounds for '" + label + "'");
        }
        String x = Integer.toString((coords[0] + coords[2]) / 2);
        String y = Integer.toString((coords[1] + coords[3]) / 2);
        if (longPress) {
            run("shell", "input", "swipe", x, y, x, y, "800");
        } else {
            run("shell", "input", "tap", x, y);
        }
    }

    private void capture(String name, List<String> required, List<String> absent) throws Exception {
        for (String label : required) {
            waitFor(label);
        }
        Tree tree = tree();
        if (tree == null) {
            throw new IOException(name + ": UIAutomator did not return a complete UI tree");
        }
        for (String label : absent) {
            if (tree.find(label) != null) {
                throw new IOException(name + ": unexpected '" + label + "'");
            }
        }
        Files.writeString(output.resolve(name + ".xml"), tree.xml());
        Path png = output.resolve(name + ".png");
        Files.write(png, run("exec-out", "screencap", "-p"));
        System.out.println("Captured " + png);
    }

    private void captureScene(boolean after) throws Exception {
        run("shell", "am", "force-stop", PACKAGE);
        run("shell", "am", "start", "-W", "-n", PACKAGE + "/ai.openclaw.app.MainActivity",
                "--ez", "openclaw.screenshotMode", "true", "--es", "openclaw.screenshotScene", "snooze");
        tap("Show Sidebar", false);
        tap("Threads", false);
        waitFor("Recent");
        if (after) {
            capture("threads-recent", List.of("Trip checklist"), List.of("Weekend reading"));
        } else {
            capture("threads-recent", List.of("Trip checklist", "Weekend reading"), List.of("Snoozed"));
            capture("threads-no-snoozed-pill", List.of("Recent", "Current"), List.of("Snoozed"));
        }
        tap("Trip checklist", true);
        capture("active-row-menu", after ? List.of("Pin", "Snooze") : List.of("Pin"),
                after ? List.of() : List.of("Snooze"));
        run("shell", "input", "keyevent", "4");
        if (after) {
            tap("Snoozed", false);
            if (!waitFor("Weekend reading").hasTextStartingWith("Wakes ")) {
                throw new IOException("Snoozed row does not show its wake time");
            }
            capture("threads-snoozed", List.of("Weekend reading"), List.of("Trip checklist"));
        }
        tap("Weekend reading", true);
        if (waitFor("Pin").hasTextStartingWith("Wake session · ") != after) {
            throw new IOException("Wake session menu state does not match capture phase");
        }
        capture("snoozed-row-menu", List.of("Pin"), List.of("Snooze"));
    }

    public static void main(String[] args) throws Exception {
        new CaptureSessionSnooze(args[0], args[1], Path.of(args[3])).captureScene(args[2].equals("after"));
    }
}
