use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};

fn main() -> io::Result<()> {
    let marker = std::env::args_os()
        .nth(1)
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "missing marker path"))?;
    let contents = fs::read_to_string(&marker)?;
    match OpenOptions::new().write(true).open(&marker) {
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            println!("{}", contents.trim());
            Ok(())
        }
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::other("protected marker opened for writing")),
    }
}
