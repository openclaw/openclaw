use std::io::{self, BufRead, Read, Write};
use std::time::Duration;

fn read_reply(input: &mut impl BufRead) -> io::Result<String> {
    let mut line = String::new();
    if input.take(33).read_line(&mut line)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "input closed before reply",
        ));
    }
    line.strip_suffix('\n')
        .filter(|token| token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid reply"))
}

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    writeln!(output, "request 1 {}", std::process::id())?;
    output.flush()?;
    writeln!(output, "request 2 {}", read_reply(&mut input)?)?;
    output.flush()?;
    let second = read_reply(&mut input).inspect_err(|_| {
        if std::env::args().nth(1).as_deref() == Some("--hold-on-disconnect") {
            std::thread::sleep(Duration::from_secs(15));
        }
    })?;
    writeln!(output, "complete {second}")?;
    output.flush()
}
