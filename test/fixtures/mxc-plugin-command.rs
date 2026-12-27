use std::io::{self, Read, Write};

fn write_hex(out: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    for byte in bytes {
        write!(out, "{byte:02x}")?;
    }
    writeln!(out)
}

fn main() -> io::Result<()> {
    const MAX_INPUT: usize = 64 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take((MAX_INPUT + 1) as u64)
        .read_to_end(&mut input)?;
    if input.len() > MAX_INPUT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "input too large",
        ));
    }

    let mut out = io::BufWriter::new(io::stdout().lock());
    for arg in std::env::args().skip(1) {
        write_hex(&mut out, arg.as_bytes())?;
    }
    write_hex(&mut out, &input)?;
    out.flush()
}
