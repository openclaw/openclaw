import Foundation
import Swabble

func configDiagnostic(_ error: any Error) -> String {
    switch error {
    case ConfigError.missingConfig:
        "Config: File not found or inaccessible. Check the path and permissions."
    case is DecodingError:
        "Config: Invalid settings. Check the JSON syntax and fields."
    default:
        "Config: Could not read the file. Check the path and permissions."
    }
}
